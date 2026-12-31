import type { WikiItem, WikiSectionKey, WikiSourceCitation } from '@sara/contracts'

import type { JsonValue } from '../../../security/AuthenticatedJsonPayloadCipher'

import { computeWikiItemKey } from './ObjectWikiIdentity'
import type { ObjectWikiPersistedContent } from './ObjectWikiProjectionContracts'

/**
 * How a wiki page is stored, as opposed to how it is served.
 *
 * `object_projection_bounds_check` caps `content_ciphertext` at 262,144 bytes, and AES-GCM
 * ciphertext is exactly as long as its plaintext, so that CHECK is a cap on the serialized page.
 * Measured 2026-09-06 on the owner tenant's `object_wiki.contact.v1` head (105 admitted units,
 * 145 items, 188,227 bytes stored — 71.8% of the bound, and a 108-unit regeneration was rejected
 * outright by the CHECK after a successful 44 s provider call):
 *
 *   sections            184,637 B (98.1%)   of which recent_changes 57,370, sources 48,253
 *   per item: sources    56,704 B (30.1%)   42 distinct citations repeated over 231 instances
 *   per item: unit_heads 48,381 B (25.7%)   a 64-hex head hash per cited unit, per item
 *   per item: statement  21,318 B (11.3%)   the only field that is actually the page's text
 *
 * ~90% of the payload is therefore neither the model's text nor anything a reader could not
 * reconstruct. Three redundancies, removed here and only here:
 *
 * 1. A citation is copied into every item that cites it. 42 citations, 231 copies. Stored once in
 *    `payload_compaction.citations`; an item keeps the ordered `source_refs` it had.
 * 2. `unit_heads` repeats `(head_key_hash, head_version)` per item, and a unit that appears in a
 *    home section, in `recent_changes` and in `sources` carries the same 64-hex hash three times.
 *    Stored once per unit in `payload_compaction.unit_heads`; the item's own `unit_ids` (sorted,
 *    which is the order `buildItem` emits heads in) reconstructs the array exactly, including the
 *    "head-backed units only" rule — a head-less historical unit is simply not in the map.
 * 3. Every `recent_changes` item is a field-for-field copy of an item in a home section, with only
 *    `section` and the derived `item_key` differing (`ObjectWikiRenderer`: the view is built by
 *    spreading the home item). Measured: all 40 of them. Stored as an ordered list of the home
 *    `item_key` each entry was copied from.
 *
 * Nothing is dropped and nothing is truncated: `expandObjectWikiContent` returns the same page the
 * renderer produced, byte for byte, so no reader, no test on rendered output, and no wire contract
 * changes. `sources` deliberately keeps its items — its unit sets are not a copy of one home
 * item's — and gets its saving from 1 and 2.
 *
 * Backward compatibility without a `content_schema` bump: a page stored before this change has no
 * `payload_compaction` key, and `expandObjectWikiContent` returns such a value untouched. The
 * marker IS the version, so the decoder accepts both shapes and neither the projection identity
 * hash, the coverage hash, the source-set hash nor the evidence-set hash moves (none of them is
 * computed from the serialized content).
 */
export const OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION = 1 as const

/**
 * The database's own cap on one stored page, mirrored in process.
 *
 * `object_projection_bounds_check` (database/forward/migrations/
 * 20260801000000_semantic_payload_encryption_scope_v1.sql:269-277) enforces
 * `octet_length(content_ciphertext) <= 262144`, and AES-GCM ciphertext is exactly as long as its
 * plaintext, so this is a cap on the serialized page. `ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES`
 * (524,288) is the CIPHER's guard and is twice this number, which is why an oversized page passed
 * every in-process check and was rejected by Postgres instead: measured 2026-09-06, a 108-unit
 * regeneration of the owner tenant's contact page failed on the CHECK after a successful 44 s
 * provider call, the transaction rolled back, and the page kept serving its 2026-09-05 rendering
 * with nothing said about it anywhere.
 *
 * This constant makes the same limit fail IN the writer, with the byte count and a reason code,
 * one step before the database says the same thing without either.
 *
 * 262,144 -> 524,288 (migration V20261016012811, plan item 1.9): pages at the admission bound
 * (OBJECT_WIKI_MAX_UNITS = 250) measured 272,029 B and 275,090 B on Demo 2026-10-16 and failed
 * permanently. The new value equals `ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES`, so the cipher guard
 * and the storage cap are one bound again. Must stay equal to the CHECK; the migration has to be
 * applied before this code writes a page above 262,144 B.
 */
export const OBJECT_WIKI_STORED_CONTENT_MAX_BYTES = 524_288

/** Serialized size of what `compactObjectWikiContent` returns, in bytes. */
export function objectWikiStoredContentBytes(stored: unknown): number {
  return Buffer.byteLength(JSON.stringify(stored) ?? '', 'utf8')
}

/** Sections whose items are copies of items that live elsewhere on the page. */
const RECENT_CHANGES: WikiSectionKey = 'recent_changes'
const VIEW_SECTIONS: ReadonlySet<WikiSectionKey> = new Set<WikiSectionKey>([
  RECENT_CHANGES,
  'sources',
])

type StoredItem = Omit<WikiItem, 'sources' | 'unit_heads'> & { readonly source_refs: string[] }
/** A `recent_changes` entry that is a verbatim copy of the home item with this `item_key`. */
interface StoredItemRef {
  readonly r: string
}
type StoredEntry = StoredItem | StoredItemRef

interface StoredCompaction {
  readonly version: typeof OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION
  readonly citations: WikiSourceCitation[]
  /** `[unit_id, head_key_hash, head_version]`, sorted by `unit_id`. */
  readonly unit_heads: Array<[string, string, number]>
}

function isItemRef(entry: StoredEntry): entry is StoredItemRef {
  return typeof (entry as StoredItemRef).r === 'string' && !('item_key' in entry)
}

/** A `recent_changes` item is a twin when only `section` and the derived `item_key` differ. */
function twinKey(item: WikiItem): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(item).filter(([field]) => field !== 'item_key' && field !== 'section')
    )
  )
}

/**
 * The page as it is written to `object_projection.content_*`. Pure: it reads `content` and returns
 * a fresh plain JSON value, so the caller's page object is untouched.
 */
export function compactObjectWikiContent(content: ObjectWikiPersistedContent): {
  readonly [key: string]: JsonValue
} {
  const citations = new Map<string, WikiSourceCitation>()
  const heads = new Map<string, [string, string, number]>()
  for (const section of content.sections) {
    for (const item of section.items) {
      for (const citation of item.sources) {
        if (!citations.has(citation.source_ref)) citations.set(citation.source_ref, citation)
      }
      for (const head of item.unit_heads) {
        if (!heads.has(head.unit_id)) {
          heads.set(head.unit_id, [head.unit_id, head.head_key_hash, head.head_version])
        }
      }
    }
  }

  const homeKeyByTwin = new Map<string, string>()
  for (const section of content.sections) {
    if (VIEW_SECTIONS.has(section.key)) continue
    for (const item of section.items) {
      const key = twinKey(item)
      // First writer wins: two home items that are identical apart from their section would both
      // rebuild the same `recent_changes` entry, so either is a correct source.
      if (!homeKeyByTwin.has(key)) homeKeyByTwin.set(key, item.item_key)
    }
  }

  const storedItem = (item: WikiItem): StoredItem => {
    const stored: Record<string, unknown> = { ...item }
    delete stored.sources
    delete stored.unit_heads
    return {
      ...(stored as Omit<WikiItem, 'sources' | 'unit_heads'>),
      source_refs: item.sources.map((citation) => citation.source_ref),
    }
  }

  const sections = content.sections.map((section) => {
    const entries: StoredEntry[] = section.items.map((item) => {
      if (section.key !== RECENT_CHANGES) return storedItem(item)
      const home = homeKeyByTwin.get(twinKey({ ...item, section: 'identity' }))
      return home ? { r: home } : storedItem(item)
    })
    return { ...section, items: entries }
  })

  const compaction: StoredCompaction = {
    version: OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION,
    citations: [...citations.values()],
    unit_heads: [...heads.values()].sort((left, right) => (left[0] < right[0] ? -1 : 1)),
  }
  return JSON.parse(JSON.stringify({ ...content, sections, payload_compaction: compaction })) as {
    readonly [key: string]: JsonValue
  }
}

/**
 * The stored value as the page it was rendered as. A value without `payload_compaction` is a page
 * stored before an internal task and is returned unchanged — that is what makes this readable in
 * both directions without a `content_schema` bump.
 */
export function expandObjectWikiContent(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const stored = value as Record<string, unknown>
  const compaction = stored.payload_compaction as StoredCompaction | undefined
  if (!compaction || compaction.version !== OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION) return value
  if (!Array.isArray(stored.sections)) return value

  const citations = new Map(compaction.citations.map((entry) => [entry.source_ref, entry]))
  const heads = new Map(
    compaction.unit_heads.map(([unitId, hash, version]) => [
      unitId,
      { unit_id: unitId, head_key_hash: hash, head_version: version },
    ])
  )
  // Field order is `ObjectWikiRenderer.buildItem`'s, so an expanded page serializes to the same
  // bytes the renderer produced rather than merely to an equal object.
  const expandItem = (entry: StoredItem, section: WikiSectionKey): WikiItem => ({
    item_key: entry.item_key,
    section,
    statement: entry.statement,
    // Rebuilt in place, not appended: the optional truncation flags sit directly after the field
    // they qualify in `buildItem`, and an expanded page must serialize to the renderer's bytes.
    ...(entry.statement_truncated ? { statement_truncated: true as const } : {}),
    rendering: entry.rendering,
    unit_ids: entry.unit_ids,
    ...(entry.original_statements
      ? { original_statements: entry.original_statements }
      : {}),
    // `unit_ids` is sorted, which is exactly the order `buildItem` emits `unit_heads` in, and a
    // head-less unit is absent from the map — so this rebuilds the array the renderer produced.
    unit_heads: entry.unit_ids.flatMap((unitId) => (heads.has(unitId) ? [heads.get(unitId)!] : [])),
    support_state: entry.support_state,
    confirmation_state: entry.confirmation_state,
    contested: entry.contested,
    observed_at: entry.observed_at,
    valid_from: entry.valid_from,
    valid_until: entry.valid_until,
    limitations: entry.limitations,
    ...(entry.limitations_truncated ? { limitations_truncated: true as const } : {}),
    // A ref the dictionary does not know is dropped rather than invented: the item keeps every
    // citation that was actually stored, and nothing is fabricated for a reader to cite.
    sources: entry.source_refs.flatMap((ref) => (citations.has(ref) ? [citations.get(ref)!] : [])),
    last_revision_id: entry.last_revision_id,
    ...(entry.work_state ? { work_state: entry.work_state } : {}),
  })

  const sections = stored.sections as Array<{ key: WikiSectionKey; items: StoredEntry[] }>
  const byHomeKey = new Map<string, WikiItem>()
  const expanded = sections.map((section) => {
    if (VIEW_SECTIONS.has(section.key)) return section
    const items = section.items.map((entry) => expandItem(entry as StoredItem, section.key))
    for (const item of items) byHomeKey.set(item.item_key, item)
    return { ...section, items }
  })

  const result = expanded.map((section, index) => {
    if (!VIEW_SECTIONS.has(section.key)) return section
    const items = (sections[index]!.items as StoredEntry[]).map((entry) => {
      if (!isItemRef(entry)) return expandItem(entry as StoredItem, section.key)
      const home = byHomeKey.get(entry.r)
      // A dangling ref would silently delete a line from the page, so it fails loudly instead:
      // the caller turns this into WIKI_PROJECTION_CONTENT_INVALID.
      if (!home) throw new Error(`OBJECT_WIKI_COMPACTION_REF_UNRESOLVED:${entry.r}`)
      // The renderer builds the view by spreading the home item and recomputing the key, so the
      // rebuild does exactly that — same fields, same order, view section, derived key.
      return {
        ...home,
        item_key: computeWikiItemKey(section.key, home.unit_ids),
        section: section.key,
      }
    })
    return { ...section, items }
  })

  const rest: Record<string, unknown> = { ...stored }
  delete rest.payload_compaction
  return { ...rest, sections: result }
}
