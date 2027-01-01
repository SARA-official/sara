import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
const assetRef = /^asset:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
// Use the same whitespace as PostgreSQL's \s under the C collation.
const quoteWhitespace = /[\t-\r ]+/g

function originalOffset(text: string, normalizedOffset: number): number {
  let removed = 0
  for (const match of text.matchAll(quoteWhitespace)) {
    if (match.index - removed >= normalizedOffset) break
    removed += match[0].length - 1
  }
  return normalizedOffset + removed
}

/** Match only whitespace differences and return the literal source span in UTF-16 coordinates. */
export function findQuoteSpan(text: string, quote: string): { quote: string; startOffset: number } | undefined {
  if (!quote.length) return undefined
  const normalizedQuote = quote.replace(quoteWhitespace, ' ')
  const index = text.replace(quoteWhitespace, ' ').indexOf(normalizedQuote)
  if (index < 0) return undefined
  const startOffset = originalOffset(text, index)
  const endOffset = originalOffset(text, index + normalizedQuote.length)
  return { quote: text.slice(startOffset, endOffset), startOffset }
}

export const runQuoteMetadataFields = new Set([
  'input', 'arguments', 'request', 'selector', 'selectors', 'provenance', 'read_adapter_meta', 'canonical_receipt',
])

export const workspaceQuoteNoteFields = ['limitations', 'warnings', 'gaps'] as const

export function quoteResultRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function decodeRunQuoteResult(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

export function workspaceQuoteContent(data: Record<string, unknown>, plainText?: string): unknown[] {
  return [
    data.records, data.results, data.fragments, data.message, data.messages, data.text, data.title,
    data.content, data.body, data.snippet, data.answer_box, data.knowledge_graph, data.people_also_ask, plainText,
  ]
}

export function workspaceQuoteNotes(...receipts: Record<string, unknown>[]): unknown[] {
  return receipts.flatMap(body => workspaceQuoteNoteFields.map(field => body[field]))
}

export function* runQuoteStrings(value: unknown, skipFields?: ReadonlySet<string>): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) {
    for (const child of value) yield* runQuoteStrings(child, skipFields)
  } else {
    for (const [key, child] of Object.entries(quoteResultRecord(value))) {
      if (!skipFields?.has(key)) yield* runQuoteStrings(child, skipFields)
    }
  }
}

export function findRunQuoteText(value: unknown, quote: string, skipFields?: ReadonlySet<string>): string | undefined {
  for (const text of runQuoteStrings(value, skipFields)) {
    if (findQuoteSpan(text, quote)) return text
  }
}

/** The one set check before any document is opened: which of these refs can still hold which quote.
 * A ref is left out only when its current stored text is there and lacks one of the quote's words
 * (a match across other whitespace still holds every word). A document without stored text stays in,
 * the reader may extract it. This grants nothing: every ref kept is opened through
 * readRunDocumentQuote and its rights checks as before. */
export async function listDocumentQuoteCandidatesByQuote(db: Kysely<Database>, input: {
  tenantId: string
  refs: readonly string[]
  quotes: readonly string[]
}): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const candidates = new Map(input.quotes.map(quote => [quote, new Set<string>()]))
  const refs = [...new Set(input.refs)].filter(ref => assetRef.test(ref))
  const quotes = [...candidates.keys()].filter(quote => quote.length)
  if (!refs.length || !quotes.length) return candidates
  const words = JSON.stringify(quotes.map(quote => quote.split(quoteWhitespace).filter(Boolean)))
  // The named assets are read first, by id: comparing each ref inside the join reads every asset of the tenant.
  const { rows } = await sql<{ ref: string; position: string }>`
    WITH stored_text AS MATERIALIZED (
      SELECT asset.id AS asset_id, stored.text_plain FROM public.assets asset
      JOIN public.asset_versions version ON version.asset_id = asset.id
        AND version.version_number = asset.current_version AND version.deleted_at IS NULL
      JOIN public.asset_text stored ON stored.asset_version_id = version.id
      WHERE asset.tenant_id = ${input.tenantId}::uuid AND asset.id = ANY(${refs.map(ref => ref.slice('asset:'.length))}::uuid[])
        AND stored.text_plain <> ''
    )
    SELECT requested.ref, quote.position
    FROM unnest(${refs}::text[]) AS requested(ref)
    CROSS JOIN jsonb_array_elements(${words}::jsonb) WITH ORDINALITY AS quote(words, position)
    WHERE NOT EXISTS (
      SELECT 1 FROM stored_text stored
      WHERE stored.asset_id = substr(requested.ref, 7)::uuid
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(quote.words) AS word(value)
          WHERE position(word.value in stored.text_plain) = 0)
    )
  `.execute(db)
  for (const row of rows) candidates.get(quotes[Number(row.position) - 1]!)!.add(row.ref)
  return candidates
}

export async function listDocumentQuoteCandidates(db: Kysely<Database>, input: {
  tenantId: string
  refs: readonly string[]
  quote: string
}): Promise<ReadonlySet<string>> {
  return (await listDocumentQuoteCandidatesByQuote(db, { ...input, quotes: [input.quote] })).get(input.quote)!
}

/** Reopen the returned documents as the acting user and find the literal span. */
export async function readRunDocumentQuote(db: Kysely<Database>, input: {
  tenantId: string
  userId: string
  refs: readonly string[]
  quote: string
  signal?: AbortSignal
}): Promise<{ ref: string; quote: string; startOffset: number } | null> {
  const { tenantId, userId, quote, signal } = input
  const refs = [...new Set(input.refs)].filter(ref => assetRef.test(ref))
  if (!refs.length || !quote.length) return null

  signal?.throwIfAborted()
  const [{ resolvePreparedObjectMailboxAccess }, { WorkspaceDocumentReadGateway }, { ReadAdapterRequestError }] = await Promise.all([
    import('../prepared-metadata/PreparedObjectReadService'),
    import('../read-adapters/WorkspaceDocumentReadGateway'),
    import('../read-adapters/ReadAdapter'),
  ])
  const mailboxAccess = await resolvePreparedObjectMailboxAccess(db, { use: 'reading', tenantId, userId })
  const reader = new WorkspaceDocumentReadGateway(db)
  const normalizedQuoteLength = quote.replace(quoteWhitespace, ' ').length
  for (const ref of refs) {
    let cursor: string | undefined
    let tail = ''
    let lengthBeforePage = 0
    try {
      do {
        signal?.throwIfAborted()
        const page = await reader.detail({
          domain: 'document', tenantId, userId, readMode: 'detail', recordRef: ref,
          answerContract: 'verify', count: 1, cursor, mailboxAccess, signal,
        })
        signal?.throwIfAborted()
        cursor = page.continuation.token ?? undefined
        for (const record of page.records) {
          if (typeof record.extracted_text !== 'string') continue
          const text = tail + record.extracted_text
          const match = findQuoteSpan(text, quote)
          // A trailing whitespace run may continue on the next page.
          if (match && (!cursor || !/[\t-\r ]$/.test(match.quote) ||
              match.startOffset + match.quote.length < text.length)) {
            return { ref, quote: match.quote, startOffset: lengthBeforePage - tail.length + match.startOffset }
          }
          const keepFrom = Math.max(0, text.replace(quoteWhitespace, ' ').length - normalizedQuoteLength)
          tail = text.slice(originalOffset(text, keepFrom))
          lengthBeforePage += record.extracted_text.length
        }
      } while (cursor)
      const match = findQuoteSpan(tail, quote)
      if (match) return { ref, quote: match.quote, startOffset: lengthBeforePage - tail.length + match.startOffset }
    } catch (error) {
      if (!(error instanceof ReadAdapterRequestError) || error.code !== 'not_found') throw error
    }
  }
  return null
}
