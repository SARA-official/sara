import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { object } from '../sdk/returnedPages'
import type { CitationHeading } from '../session/knowledgeCitations'

type Row = Record<string, unknown>
export type KnowledgeQuote = (row: Row, number: string, heading: string, body: string) => void
export type QuoteReader = (root: Row, page: Row) => KnowledgeQuote | undefined

type Quote = {
  ref: string; number: string; heading: string; body: string; row: Row; view: 'changes' | 'search' | 'detail'
}
type Scope = { tenantId: string; actorId: string; runId: string; turnId: string }

/** Only the two host renderers know which text is a complete original. Bind that exact
 * span to the logical result, never to a number or Markdown found in the transcript. */
export function createKnowledgeQuotes(scope: Scope) {
  const batches = new WeakMap<ChatMessage, { content: string; quotes: Quote[]; cite: CitationHeading }>()

  function capture(cite: CitationHeading, render: (reader: QuoteReader) => ChatMessage) {
    const quotes: Quote[] = []
    const message = render((root, page) => {
      const meta = page.read_adapter_meta
      if (!object(meta) || !object(meta.knowledge_view) || meta.knowledge_view.area !== 'development') return
      const view = meta.knowledge_view.view
      if (!(view === 'changes' && meta.query_shape === 'current_state.changes_digest' && object(meta.change_overview)) &&
          !(view === 'search' && meta.query_shape === 'knowledge.atomic_search') &&
          !(view === 'changes' && meta.query_shape === 'knowledge.atomic_unit')) return
      const marker = root.record_change_references
      if (!object(marker) || marker.schema !== RECORD_CHANGE_REFERENCES_SCHEMA || !Array.isArray(marker.bindings) ||
          !marker.bindings.some(b => object(b) && b.kind === 'read_result' && b.read === true && !b.stale &&
            b.source_tool === 'workspace_read' && b.tenantId === scope.tenantId && b.actorId === scope.actorId &&
            b.runId === scope.runId && b.turnId === scope.turnId)) return
      // Combined broker results carry only the last adapter's refs at the top.
      // Match each rendered row to its own page, including empty pages and later refusals.
      const pages = page.page_metadata
      const verified = new Set<Row>()
      if (Array.isArray(pages) && pages.length) {
        if (!Array.isArray(page.records)) return
        let offset = 0
        for (const part of pages) {
          const count = part?.record_count, local = part?.read_adapter_meta
          if (!Number.isSafeInteger(count) || count < 0 || count > page.records.length - offset) return
          if (local?.query_shape === meta.query_shape && local?.knowledge_view?.area === 'development' &&
              local.knowledge_view.view === view && Array.isArray(local.source_refs) && Array.isArray(part.provenance?.source_refs)) {
            for (const row of page.records.slice(offset, offset + count)) {
              if (object(row) && local.source_refs.includes(row.ref) && part.provenance.source_refs.includes(row.ref)) verified.add(row)
            }
          }
          offset += count
        }
        if (offset !== page.records.length) return
      }
      return (row, number, heading, body) => {
        // The number was issued only for a matching combined provenance ref and title.
        const ref = row.ref
        if (!number || typeof ref !== 'string' || row.line || !row.title) return
        if (Array.isArray(pages) && pages.length ? !verified.has(row)
          : !Array.isArray(meta.source_refs) || !meta.source_refs.includes(ref)) return
        quotes.push({ ref, number, heading, body, row, view: meta.query_shape === 'knowledge.atomic_unit' ? 'detail' : view })
      }
    })
    if (quotes.length) {
      // A grouped renderer may have discarded or reordered a candidate. Admit only
      // complete, non-overlapping spans in the order actually witnessed.
      let cursor = 0
      for (const { heading, body } of quotes) {
        const block = JSON.stringify(heading + '\n' + body).slice(1, -1)
        const start = message.content.indexOf(block, cursor)
        if (start < 0) return message
        cursor = start + block.length
      }
      batches.set(message, { content: message.content, quotes, cite })
    }
    return message
  }

  // The host renders grouped reads in order. A repeated heading can be addressed only
  // if the renderer witnessed every occurrence, including the first one.
  function span(message: ChatMessage, quote: Quote) {
    const block = JSON.stringify(quote.heading + '\n' + quote.body).slice(1, -1)
    const start = message.content.indexOf(block)
    if (start === -1) return
    if (start === message.content.lastIndexOf(block)) return { start, end: start + block.length }
    const matches = batches.get(message)!.quotes.filter(q => q.heading === quote.heading && q.body === quote.body)
    let cursor = 0, selected = -1
    for (const match of matches) {
      const at = message.content.indexOf(block, cursor)
      if (at === -1) return
      if (match === quote) selected = at
      cursor = at + block.length
    }
    if (selected !== -1 && message.content.indexOf(block, cursor) === -1)
      return { start: selected, end: selected + block.length }
  }

  function project(messages: ChatMessage[]) {
    // A compacted, cloned or replaced message cannot carry its old span. Compute
    // targets afresh in send order, leaving both durable results untouched.
    const first = new Map<string, { quote: Quote; message: ChatMessage }>()
    return messages.map(message => {
      const batch = batches.get(message)
      if (!batch || message.content !== batch.content) return message
      const replacements: { start: number; end: number; text: string }[] = []
      for (const quote of batch.quotes) {
        const { ref, number, heading, body, row } = quote
        const target = first.get(ref)
        if (!target) { first.set(ref, { quote, message }); continue }
        const previous = target.quote
        if (previous.number !== number || previous.body !== body ||
            previous.row.value !== row.value || previous.row.title !== row.title ||
            previous.row.observed_at !== row.observed_at || previous.row.recorded_at !== row.recorded_at ||
            previous.row.development_state !== row.development_state || previous.row.qualification !== row.qualification) continue
        const sign = batch.cite.sign?.(ref)
        if (!sign || sign + ' ' !== number) continue
        const pointer = 'Same original as ' + sign + '. Full text under this number.'
        if (Buffer.byteLength(pointer) >= Buffer.byteLength(body)) continue
        const current = span(message, quote), earlier = span(target.message, previous)
        if (!current || !earlier || (target.message === message && earlier.end > current.start)) continue
        replacements.push({ ...current, text: JSON.stringify(heading + '\n' + pointer).slice(1, -1) })
      }
      let content = message.content
      let next = content.length
      for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) {
        if (end > next) return message
        content = content.slice(0, start) + text + content.slice(end)
        next = start
      }
      return content === message.content ? message : { ...message, content }
    })
  }
  return { capture, project }
}
