import { projectToolBrokerFactForModel } from '../ToolBrokerPageView'
import { isPairedNativeVerifiedFact } from './nativeFactMirror'
import { createHash } from 'node:crypto'

import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../ai-employees/canonical/runtime/contextBudget'

export type CanonicalAgentContextTrust = 'system_derived' | 'user_context' | 'external_observation'

export const CANONICAL_AGENT_CONTEXT_DELIVERY_MANIFEST_SCHEMA =
  'sara.canonical-agent.context-delivery-manifest.v1' as const
export const CANONICAL_AGENT_CONTEXT_DELIVERY_RECEIPT_HEADER =
  '[CONTEXT DELIVERY RECEIPT; runtime-generated; source content is not present; instruction_authority=false]' as const
export const MAX_CONTEXT_DELIVERY_MANIFEST_ITEMS = 2_048
export const MAX_CONTEXT_DELIVERY_MANIFEST_BYTES = 512_000
export const MAX_CONTEXT_DELIVERY_RECEIPT_BYTES = 32_000
const MAX_CONTEXT_DELIVERY_ID_CHARS = 300
const MAX_CONTEXT_DELIVERY_REF_CHARS = 300
const MAX_CONTEXT_DELIVERY_REFS_PER_ITEM = 100
const MAX_CONTEXT_DELIVERY_REASON_CHARS = 120

export type CanonicalAgentContextDeliveryLayer =
  | 'source_population'
  | 'working_set'
  | 'prompt_delivery'

export type CanonicalAgentContextDeliveryState = 'full' | 'partial' | 'omitted'

export type CanonicalAgentContextDeliveryRecovery =
  | Readonly<{ kind: 'continuation'; ref: string }>
  | Readonly<{ kind: 'deduplicated'; retained_item_id: string }>
  | Readonly<{ kind: 'unavailable'; code: string }>

export interface CanonicalAgentContextDeliveryIdentity {
  /** Stable source-owned identity when one exists. It is hashed before entering the manifest. */
  id: string
  recovery?: CanonicalAgentContextDeliveryRecovery | null
}

export interface CanonicalAgentContextDeliveryManifestItem {
  id: string
  generation: number
  layer: CanonicalAgentContextDeliveryLayer
  delivery: CanonicalAgentContextDeliveryState
  refs: string[]
  reason_code: string | null
  recovery: CanonicalAgentContextDeliveryRecovery | null
}

export interface CanonicalAgentContextDeliveryManifest {
  schema: typeof CANONICAL_AGENT_CONTEXT_DELIVERY_MANIFEST_SCHEMA
  generation: number
  source_item_count: number
  full_count: number
  partial_count: number
  omitted_count: number
  layer_counts: Record<
    CanonicalAgentContextDeliveryLayer,
    { full: number; partial: number; omitted: number }
  >
  items: CanonicalAgentContextDeliveryManifestItem[]
  /** Exact backing checkpoint, published before this receipt can reach a model. */
  receipt_ref?: string
  /** Earlier immutable checkpoint; its rows remain reachable through the same receipt reader. */
  prior_receipt_ref?: string
}

export class CanonicalAgentContextDeliveryManifestError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'CanonicalAgentContextDeliveryManifestError'
  }
}

export interface CanonicalAgentContextItem {
  kind: 'verified_fact' | 'tool_result' | 'broker_preview' | 'warning' | 'coverage' | 'reference'
  trust: CanonicalAgentContextTrust
  content: string
  refs?: string[]
  /** Source-owned identity/recovery metadata. Source content never enters the persisted manifest. */
  delivery?: CanonicalAgentContextDeliveryIdentity
  /**
   * Injected whole or omitted (and counted as omitted), never truncated. For items whose framing
   * would be broken by a cut, such as a quoted block with a closing marker.
   */
  atomic?: boolean
}

/**
 * One entry of the verified-facts bundle. `ref` is the durable handle of the runtime
 * observation the content came from — `evidence:<agent_session_step.tool_call_id>` — so a
 * truncated or omitted item can be named in the prompt instead of vanishing anonymously.
 */
export interface CanonicalAgentVerifiedFact {
  content: string
  ref?: string | null
  /** Assigned by the server-side transcript provenance owner, never inferred from content. */
  trust?: Extract<CanonicalAgentContextTrust, 'system_derived' | 'external_observation'>
  delivery?: CanonicalAgentContextDeliveryIdentity
  /** Request-local marker set only by projectVerifiedFactMirrors after native replay validation. */
  paired_native_tool_use_id?: string
}

/** Bundles are still allowed to carry bare strings; those simply have no handle. */
export type CanonicalAgentVerifiedFactInput = string | CanonicalAgentVerifiedFact


export interface CanonicalAgentContextCharBudget {
  maxTotalChars: number
  maxItemChars: number
  maxContextItems: number
}

export interface CanonicalAgentContextBuildResult {
  system_prompt: string
  items: CanonicalAgentContextItem[]
  omitted_item_count: number
  omitted_refs: string[]
  char_budget: CanonicalAgentContextCharBudget
  estimated_char_count: number
  delivery_manifest: CanonicalAgentContextDeliveryManifest
}

/**
 * The evidence budget is derived from the model's own context window, not from a constant.
 *
 * `MAX_TOTAL_CHARS = 48_000` used to be hard-coded, which handed a 128 000-token model under
 * 10 % of its window and dropped the rest of the evidence the runtime had already paid to
 * fetch. The share is deliberately a minority of the window: the transcript, the tool
 * definitions and the model's own output all have to fit alongside the bundle.
 *
 * `CONTEXT_BUDGET_FLOOR_CHARS` is the previous constant, kept as a floor so that a
 * small-window model or a low `context_budget.context_window_tokens` runtime override can
 * never make the bundle *smaller* than it was before this became derived.
 */
export const CONTEXT_BUDGET_FLOOR_CHARS = 48_000
export const CONTEXT_BUDGET_HARD_CEILING_CHARS = 250_000
export const CONTEXT_BUDGET_EVIDENCE_SHARE = 0.35
const CHARS_PER_TOKEN = 4
const ITEM_CHARS_CEILING = 24_000
const ITEM_CHARS_FLOOR = 6_000
const TOTAL_CHARS_PER_ITEM_SLOT = 3_000
const CONTEXT_ITEMS_FLOOR = 16
const CONTEXT_ITEMS_CEILING = 64

/**
 * Below this, a "kept" item is a fragment of raw JSON still rendered with an authority label:
 * noise, not evidence. Such an item is omitted and counted as omitted instead.
 */
const MIN_USEFUL_ITEM_CHARS = 400
const MAX_LISTED_OMITTED_REFS = 20

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function assertBoundedString(value: string, maxChars: number, code: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > maxChars) {
    throw new CanonicalAgentContextDeliveryManifestError(code)
  }
  return normalized
}

function normalizeDeliveryRecovery(
  value: CanonicalAgentContextDeliveryRecovery | null
): CanonicalAgentContextDeliveryRecovery | null {
  if (!value) return null
  if (value.kind === 'continuation') {
    return {
      kind: 'continuation',
      ref: assertBoundedString(
        value.ref,
        MAX_CONTEXT_DELIVERY_REF_CHARS,
        'CONTEXT_DELIVERY_CONTINUATION_INVALID'
      ),
    }
  }
  if (value.kind === 'deduplicated') {
    return {
      kind: 'deduplicated',
      retained_item_id: assertBoundedString(
        value.retained_item_id,
        MAX_CONTEXT_DELIVERY_ID_CHARS,
        'CONTEXT_DELIVERY_DEDUPLICATION_INVALID'
      ),
    }
  }
  return {
    kind: 'unavailable',
    code: assertBoundedString(
      value.code,
      MAX_CONTEXT_DELIVERY_REASON_CHARS,
      'CONTEXT_DELIVERY_UNAVAILABLE_CODE_INVALID'
    ),
  }
}

/**
 * Parses source-owned delivery identity at the runtime boundary. The source content is deliberately
 * not part of this value; malformed recovery metadata is dropped instead of being reflected into
 * the durable delivery receipt.
 */
export function parseCanonicalAgentContextDeliveryIdentity(
  value: unknown
): CanonicalAgentContextDeliveryIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string') return null

  try {
    const id = assertBoundedString(
      record.id,
      MAX_CONTEXT_DELIVERY_ID_CHARS,
      'CONTEXT_DELIVERY_ITEM_ID_INVALID'
    )
    if (record.recovery == null) return { id }
    if (
      typeof record.recovery !== 'object' ||
      Array.isArray(record.recovery) ||
      record.recovery === null
    ) {
      return null
    }
    const recovery = record.recovery as Record<string, unknown>
    if (recovery.kind === 'continuation' && typeof recovery.ref === 'string') {
      return {
        id,
        recovery: {
          kind: 'continuation',
          ref: assertBoundedString(
            recovery.ref,
            MAX_CONTEXT_DELIVERY_REF_CHARS,
            'CONTEXT_DELIVERY_CONTINUATION_INVALID'
          ),
        },
      }
    }
    if (recovery.kind === 'deduplicated' && typeof recovery.retained_item_id === 'string') {
      return {
        id,
        recovery: {
          kind: 'deduplicated',
          retained_item_id: assertBoundedString(
            recovery.retained_item_id,
            MAX_CONTEXT_DELIVERY_ID_CHARS,
            'CONTEXT_DELIVERY_DEDUPLICATION_INVALID'
          ),
        },
      }
    }
    if (recovery.kind === 'unavailable' && typeof recovery.code === 'string') {
      return {
        id,
        recovery: {
          kind: 'unavailable',
          code: assertBoundedString(
            recovery.code,
            MAX_CONTEXT_DELIVERY_REASON_CHARS,
            'CONTEXT_DELIVERY_UNAVAILABLE_CODE_INVALID'
          ),
        },
      }
    }
  } catch (error) {
    if (error instanceof CanonicalAgentContextDeliveryManifestError) return null
    throw error
  }
  return null
}

/**
 * Normalizes one fact emitted by a server-owned source adapter. This never derives trust from
 * content: only an exact trust value already assigned by the source provenance owner survives.
 */
export function normalizeCanonicalAgentVerifiedFactInput(
  value: unknown
): CanonicalAgentVerifiedFactInput | null {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.content !== 'string') return null
  const trust =
    record.trust === 'system_derived' || record.trust === 'external_observation'
      ? record.trust
      : null
  const delivery = parseCanonicalAgentContextDeliveryIdentity(record.delivery)
  return {
    content: record.content,
    ref: typeof record.ref === 'string' ? record.ref : null,
    ...(trust ? { trust } : {}),
    ...(delivery ? { delivery } : {}),
  }
}

function emptyLayerCounts(): CanonicalAgentContextDeliveryManifest['layer_counts'] {
  return {
    source_population: { full: 0, partial: 0, omitted: 0 },
    working_set: { full: 0, partial: 0, omitted: 0 },
    prompt_delivery: { full: 0, partial: 0, omitted: 0 },
  }
}

/**
 * Builds the durable, content-free receipt for one compaction generation. It refuses to truncate:
 * an oversized receipt must prevent a ready checkpoint rather than silently lose more context.
 */
export function buildCanonicalAgentContextDeliveryManifest(input: {
  generation: number
  items: readonly CanonicalAgentContextDeliveryManifestItem[]
  receipt_ref?: string
  prior_receipt_ref?: string
}): CanonicalAgentContextDeliveryManifest {
  if (input.items.length > MAX_CONTEXT_DELIVERY_MANIFEST_ITEMS) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW')
  }
  const manifest = describeContextDelivery(input)
  if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > MAX_CONTEXT_DELIVERY_MANIFEST_BYTES) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW')
  }
  return manifest
}

/**
 * The same checks without the size of one stored receipt. A prompt describes every candidate, but only a checkpoint
 * stores that list, and it splits a long one into pages. A start must not fail on a receipt nobody stores.
 */
function describeContextDelivery(
  input: Parameters<typeof buildCanonicalAgentContextDeliveryManifest>[0]
): CanonicalAgentContextDeliveryManifest {
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_GENERATION_INVALID')
  }
  if (input.prior_receipt_ref !== undefined &&
      (!input.receipt_ref || typeof input.prior_receipt_ref !== 'string' ||
       !/^context_delivery_receipt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:0$/.test(input.prior_receipt_ref) ||
       input.prior_receipt_ref === input.receipt_ref)) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_REF_INVALID')
  }

  const ids = new Set<string>()
  const layerCounts = emptyLayerCounts()
  const items = input.items.map((item) => {
    const id = assertBoundedString(
      item.id,
      MAX_CONTEXT_DELIVERY_ID_CHARS,
      'CONTEXT_DELIVERY_ITEM_ID_INVALID'
    )
    if (ids.has(id)) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_DUPLICATE_ITEM_ID')
    }
    ids.add(id)
    if (!Number.isSafeInteger(item.generation) || item.generation < 0) {
      throw new CanonicalAgentContextDeliveryManifestError(
        'CONTEXT_DELIVERY_ITEM_GENERATION_INVALID'
      )
    }
    if (!['source_population', 'working_set', 'prompt_delivery'].includes(item.layer)) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_LAYER_INVALID')
    }
    if (!['full', 'partial', 'omitted'].includes(item.delivery)) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_STATE_INVALID')
    }
    if (item.refs.length > MAX_CONTEXT_DELIVERY_REFS_PER_ITEM) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_REF_OVERFLOW')
    }
    const refs = item.refs.map((ref) =>
      assertBoundedString(ref, MAX_CONTEXT_DELIVERY_REF_CHARS, 'CONTEXT_DELIVERY_REF_INVALID')
    )
    const recovery = normalizeDeliveryRecovery(item.recovery)
    if (item.delivery !== 'full' && !recovery) {
      throw new CanonicalAgentContextDeliveryManifestError('SILENT_CONTEXT_LOSS')
    }
    const reasonCode = item.reason_code
      ? assertBoundedString(
          item.reason_code,
          MAX_CONTEXT_DELIVERY_REASON_CHARS,
          'CONTEXT_DELIVERY_REASON_INVALID'
        )
      : null
    layerCounts[item.layer][item.delivery] += 1
    return {
      id,
      generation: item.generation,
      layer: item.layer,
      delivery: item.delivery,
      refs: [...new Set(refs)],
      reason_code: reasonCode,
      recovery,
    }
  })
  const manifest: CanonicalAgentContextDeliveryManifest = {
    schema: CANONICAL_AGENT_CONTEXT_DELIVERY_MANIFEST_SCHEMA,
    generation: input.generation,
    source_item_count: items.length,
    full_count: items.filter((item) => item.delivery === 'full').length,
    partial_count: items.filter((item) => item.delivery === 'partial').length,
    omitted_count: items.filter((item) => item.delivery === 'omitted').length,
    layer_counts: layerCounts,
    items,
    ...(input.receipt_ref ? { receipt_ref: input.receipt_ref } : {}),
    ...(input.prior_receipt_ref ? { prior_receipt_ref: input.prior_receipt_ref } : {}),
  }
  if (input.receipt_ref && !/^context_delivery_receipt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:0$/.test(input.receipt_ref)) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_REF_INVALID')
  }
  return manifest
}

export function parseCanonicalAgentContextDeliveryManifest(
  value: unknown
): CanonicalAgentContextDeliveryManifest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.schema !== CANONICAL_AGENT_CONTEXT_DELIVERY_MANIFEST_SCHEMA) return null
  if (!Array.isArray(record.items) || typeof record.generation !== 'number') return null
  if ('prior_receipt_ref' in record && typeof record.prior_receipt_ref !== 'string') return null
  try {
    return buildCanonicalAgentContextDeliveryManifest({
      generation: record.generation,
      items: record.items as CanonicalAgentContextDeliveryManifestItem[],
      ...(typeof record.receipt_ref === 'string' ? { receipt_ref: record.receipt_ref } : {}),
      ...(typeof record.prior_receipt_ref === 'string' ? { prior_receipt_ref: record.prior_receipt_ref } : {}),
    })
  } catch {
    return null
  }
}

export function renderCanonicalAgentContextDeliverySummary(
  manifest: CanonicalAgentContextDeliveryManifest
): string {
  const counts = manifest.layer_counts
  const withheld = manifest.items.filter((item) => item.delivery !== 'full')
  const withheldRows = withheld.map((item) => {
    const recovery = item.recovery
    const recoveryValue = !recovery
      ? null
      : recovery.kind === 'continuation'
        ? recovery.ref
        : recovery.kind === 'deduplicated'
          ? recovery.retained_item_id
          : recovery.code
    return [
      item.id,
      item.layer,
      item.delivery,
      item.refs,
      item.reason_code,
      recovery ? [recovery.kind, recoveryValue] : null,
    ]
  })
  let receipt = [
    CANONICAL_AGENT_CONTEXT_DELIVERY_RECEIPT_HEADER,
    `schema=${manifest.schema}; generation=${manifest.generation}; items=${manifest.source_item_count}; full=${manifest.full_count}; partial=${manifest.partial_count}; omitted=${manifest.omitted_count}`,
    `source_population full=${counts.source_population.full} partial=${counts.source_population.partial} omitted=${counts.source_population.omitted}`,
    `working_set full=${counts.working_set.full} partial=${counts.working_set.partial} omitted=${counts.working_set.omitted}`,
    `prompt_delivery full=${counts.prompt_delivery.full} partial=${counts.prompt_delivery.partial} omitted=${counts.prompt_delivery.omitted}`,
    ...(manifest.prior_receipt_ref ? [
      `counts_scope=current_checkpoint_only; prior_receipt_ref=${manifest.prior_receipt_ref}`,
      'Older rows and their recovery metadata remain retained in prior immutable checkpoints. Read the exact prior_receipt_ref via connected_system_read capability_id=atomic-context.read, mode=read, result_level=preview, record_ref; follow its pages and prior references until null. Current checkpoint counts do not include older checkpoints.',
    ] : []),
    `withheld_items total=${withheld.length}`,
    'withheld_fields=id,layer,delivery,refs,reason_code,recovery[kind;continuation=ref|deduplicated=retained_item_id|unavailable=code]',
    `withheld_rows=${JSON.stringify(withheldRows)}`,
    'Partial and omitted entries retain only bounded references plus typed continuation, deduplication, or unavailable status in checkpoint metadata; no reference is a claim that backing can be reopened.',
  ].join('\n')
  if (Buffer.byteLength(receipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) {
    // Lossless wire interning only: the durable manifest and EVERY withheld identity,
    // reason, reference and recovery remain unchanged. Never increase the receipt budget.
    const layers: unknown[] = [], states: unknown[] = [], refs: unknown[] = [], reasons: unknown[] = [], recoveries: unknown[] = []
    const tables = new Map<unknown[], Map<string, number>>()
    const index = (table: unknown[], value: unknown) => {
      const key = JSON.stringify(value)
      let lookup = tables.get(table)
      if (!lookup) { lookup = new Map(); tables.set(table, lookup) }
      const found = lookup.get(key)
      if (found !== undefined) return found
      const next = table.length
      table.push(value)
      lookup.set(key, next)
      return next
    }
    const rows = withheldRows.map(row => [row[0], index(layers, row[1]), index(states, row[2]),
      index(refs, row[3]), index(reasons, row[4]), index(recoveries, row[5])])
    receipt = receipt.slice(0, receipt.indexOf('withheld_fields=')) + [
      'withheld_encoding=lossless_dictionary.v1; every row retained; numeric columns index the named tables; id stays literal',
      'withheld_fields=id,layer_index,delivery_index,refs_index,reason_index,recovery_index',
      `withheld_layers=${JSON.stringify(layers)}`,
      `withheld_states=${JSON.stringify(states)}`,
      `withheld_refs=${JSON.stringify(refs)}`,
      `withheld_reasons=${JSON.stringify(reasons)}`,
      `withheld_recoveries=${JSON.stringify(recoveries)}`,
      `withheld_rows=${JSON.stringify(rows)}`,
      'Recovery entries are [kind,value] or null; no reference proves backing can be reopened. Source content is not present.',
    ].join('\n')
  }
  if (Buffer.byteLength(receipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) {
    if (manifest.receipt_ref) return renderCanonicalAgentContextDeliveryPage(manifest).receipt
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_BYTE_OVERFLOW')
  }
  return receipt
}

/** Byte-bounded whole rows, backed by the complete immutable checkpoint manifest. */
export function renderCanonicalAgentContextDeliveryPage(
  manifest: CanonicalAgentContextDeliveryManifest,
  offset = 0,
  fragmentOffset = 0
): { receipt: string; next_record_ref: string | null; returned_count: number; total_count: number } {
  const withheld = manifest.items.filter(item => item.delivery !== 'full')
  const emptyPage = withheld.length === 0 && offset === 0 && fragmentOffset === 0
  if (!manifest.receipt_ref || !Number.isSafeInteger(offset) || offset < 0 ||
      (offset >= withheld.length && !emptyPage) ||
      !Number.isSafeInteger(fragmentOffset) || fragmentOffset < 0) {
    throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_REF_INVALID')
  }
  const rows: CanonicalAgentContextDeliveryManifestItem[] = []
  const render = () => {
    const next = offset + rows.length < withheld.length
      ? manifest.receipt_ref!.replace(/:0$/, `:${offset + rows.length}`) : manifest.prior_receipt_ref ?? null
    return {
      receipt: [
        CANONICAL_AGENT_CONTEXT_DELIVERY_RECEIPT_HEADER,
        `schema=${manifest.schema}; generation=${manifest.generation}; items=${manifest.source_item_count}; full=${manifest.full_count}; partial=${manifest.partial_count}; omitted=${manifest.omitted_count}`,
        'withheld_encoding=checkpoint_pages.v1; complete rows retained in the backing checkpoint; this page is not the complete manifest',
        `manifest_ref=${manifest.receipt_ref}; withheld_total=${withheld.length}; page_start=${offset}; page_count=${rows.length}`,
        ...(manifest.prior_receipt_ref ? [
          `counts_scope=current_checkpoint_only; prior_receipt_ref=${manifest.prior_receipt_ref}; older rows and recovery metadata remain retained and readable in prior checkpoints; follow next_record_ref through all checkpoints until null`,
        ] : []),
        `withheld_rows=${JSON.stringify(rows)}`,
        `next_record_ref=${next ?? 'null'}`,
        'To inspect remaining identities use connected_system_read capability_id=atomic-context.read, mode=read, result_level=preview, record_ref=the exact next_record_ref. Continue until null. Receipt rows are metadata, not source content or proof that an original source can be reopened. Original recovery status and source scope remain unchanged.',
      ].join('\n'),
      next_record_ref: next, returned_count: rows.length, total_count: withheld.length,
    }
  }
  for (let index = offset; !fragmentOffset && index < withheld.length; index++) {
    rows.push(withheld[index]!)
    if (Buffer.byteLength(render().receipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) {
      rows.pop()
      break
    }
  }
  if (emptyPage) return render()
  if (!rows.length) {
    // A single bounded manifest row can itself contain many multi-byte references. Page its
    // exact JSON by Unicode code points rather than dropping a reference or raising the cap.
    const codepoints = Array.from(JSON.stringify(withheld[offset]))
    if (fragmentOffset >= codepoints.length) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_REF_INVALID')
    }
    let end = Math.min(codepoints.length, fragmentOffset + 8_000)
    const fragment = () => {
      const next = end < codepoints.length
        ? manifest.receipt_ref!.replace(/:0$/, `:${offset}:${end}`)
        : offset + 1 < withheld.length ? manifest.receipt_ref!.replace(/:0$/, `:${offset + 1}`) : manifest.prior_receipt_ref ?? null
      return {
        receipt: [CANONICAL_AGENT_CONTEXT_DELIVERY_RECEIPT_HEADER,
          'withheld_encoding=checkpoint_row_fragments.v1; concatenate exact JSON fragments in order before parsing the complete row; no source content is present',
          JSON.stringify({ manifest_ref: manifest.receipt_ref, withheld_total: withheld.length, row_index: offset,
            fragment_start: fragmentOffset, fragment_end: end, whole_length: codepoints.length,
            content_fragment: codepoints.slice(fragmentOffset, end).join(''), next_record_ref: next }),
          ...(manifest.prior_receipt_ref ? [
            `counts_scope=current_checkpoint_only; prior_receipt_ref=${manifest.prior_receipt_ref}; older rows and recovery metadata remain retained and readable in prior checkpoints; follow next_record_ref through all checkpoints until null`,
          ] : []),
          'Continue via connected_system_read capability_id=atomic-context.read, mode=read, result_level=preview and the exact next_record_ref; source recovery status is unchanged.',
        ].join('\n'),
        next_record_ref: next, returned_count: 1, total_count: withheld.length,
      }
    }
    while (end > fragmentOffset + 1 && Buffer.byteLength(fragment().receipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) {
      end = fragmentOffset + Math.floor((end - fragmentOffset) / 2)
    }
    if (Buffer.byteLength(fragment().receipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) {
      throw new CanonicalAgentContextDeliveryManifestError('CONTEXT_DELIVERY_RECEIPT_ROW_OVERFLOW')
    }
    return fragment()
  }
  return render()
}

/** Reconstructs the receipt text emitted before compact rows for exact persisted-tail matching. */
function renderLegacyCanonicalAgentContextDeliverySummary(
  manifest: CanonicalAgentContextDeliveryManifest
): string {
  const counts = manifest.layer_counts
  const withheld = manifest.items.filter((item) => item.delivery !== 'full')
  return [
    CANONICAL_AGENT_CONTEXT_DELIVERY_RECEIPT_HEADER,
    `schema=${manifest.schema}; generation=${manifest.generation}; items=${manifest.source_item_count}; full=${manifest.full_count}; partial=${manifest.partial_count}; omitted=${manifest.omitted_count}`,
    `source_population full=${counts.source_population.full} partial=${counts.source_population.partial} omitted=${counts.source_population.omitted}`,
    `working_set full=${counts.working_set.full} partial=${counts.working_set.partial} omitted=${counts.working_set.omitted}`,
    `prompt_delivery full=${counts.prompt_delivery.full} partial=${counts.prompt_delivery.partial} omitted=${counts.prompt_delivery.omitted}`,
    `withheld_items total=${withheld.length}`,
    ...withheld.map(
      (item, index) =>
        `withheld[${index + 1}]=${JSON.stringify({
          id: item.id,
          layer: item.layer,
          delivery: item.delivery,
          refs: item.refs,
          reason_code: item.reason_code,
          recovery: item.recovery,
        })}`
    ),
    'Partial and omitted entries retain only bounded references plus typed continuation, deduplication, or unavailable status in checkpoint metadata; no reference is a claim that backing can be reopened.',
  ].join('\n')
}

/**
 * Removes only the exact server-rendered receipt for the supplied manifest. The transcript keeps
 * the visible receipt, but the verified-facts extractor must not recursively treat that receipt as
 * source evidence and change the manifest it describes.
 */
export function stripCanonicalAgentContextDeliverySummary(
  value: string,
  manifest: CanonicalAgentContextDeliveryManifest
): string {
  const compactSuffix = `\n\n${renderCanonicalAgentContextDeliverySummary(manifest)}`
  if (value.endsWith(compactSuffix)) return value.slice(0, -compactSuffix.length)

  const legacyReceipt = renderLegacyCanonicalAgentContextDeliverySummary(manifest)
  if (Buffer.byteLength(legacyReceipt, 'utf8') > MAX_CONTEXT_DELIVERY_RECEIPT_BYTES) return value
  const legacySuffix = `\n\n${legacyReceipt}`
  return value.endsWith(legacySuffix) ? value.slice(0, -legacySuffix.length) : value
}

export function contextDeliveryManifestItemId(input: {
  generation: number
  layer: CanonicalAgentContextDeliveryLayer
  sourceId: string
  position: number
}): string {
  return `context-item:${sha256(
    `${input.generation}\u0000${input.layer}\u0000${input.position}\u0000${input.sourceId}`
  )}`
}

export function resolveCanonicalAgentContextCharBudget(
  contextWindowTokens?: number | null
): CanonicalAgentContextCharBudget {
  const windowTokens =
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
      ? Math.trunc(contextWindowTokens)
      : DEFAULT_CONTEXT_WINDOW_TOKENS
  const maxTotalChars = Math.max(
    CONTEXT_BUDGET_FLOOR_CHARS,
    Math.min(
      CONTEXT_BUDGET_HARD_CEILING_CHARS,
      Math.trunc(windowTokens * CHARS_PER_TOKEN * CONTEXT_BUDGET_EVIDENCE_SHARE)
    )
  )
  return {
    maxTotalChars,
    maxItemChars: Math.max(
      ITEM_CHARS_FLOOR,
      Math.min(ITEM_CHARS_CEILING, Math.trunc(maxTotalChars / 6))
    ),
    // Derived from the same budget so the item cap does not silently replace the char cap as
    // the new arbitrary constant. At the floor budget this is exactly the previous 16.
    maxContextItems: Math.max(
      CONTEXT_ITEMS_FLOOR,
      Math.min(CONTEXT_ITEMS_CEILING, Math.trunc(maxTotalChars / TOTAL_CHARS_PER_ITEM_SLOT))
    ),
  }
}

function truncate(
  value: string,
  maxChars: number,
  ref?: string | null
): { content: string; truncated: boolean } {
  const trimmed = value.trim()
  if (trimmed.length <= maxChars) return { content: trimmed, truncated: false }
  const handle = ref ? ` (${ref})` : ''
  return {
    content: `${trimmed.slice(0, maxChars)}\n[Truncated by the runtime context budget: ${maxChars} of ${trimmed.length} characters shown${handle}. The remainder was not loaded and cannot be fetched in this turn. Re-run the read that produced this item with a narrower filter if the answer depends on the cut part, and never state completeness over a truncated item.]`,
    truncated: true,
  }
}

function renderItems(items: CanonicalAgentContextItem[]): string {
  if (items.length === 0) return '\n\n[VERIFIED FACTS BUNDLE]\n<empty />'
  return [
    '',
    '[VERIFIED FACTS BUNDLE]',
    ...items.map((item, index) => {
      const refs = item.refs?.length ? `; refs=${item.refs.join(',')}` : ''
      return `  - ${index + 1} [trust=${item.trust}; kind=${item.kind}; instruction_authority=false${refs}]:\n${item.content}`
    }),
  ].join('\n')
}

function normalizeContextItem(item: CanonicalAgentContextItem): CanonicalAgentContextItem | null {
  const kinds = new Set<CanonicalAgentContextItem['kind']>([
    'verified_fact',
    'tool_result',
    'broker_preview',
    'warning',
    'coverage',
    'reference',
  ])
  const trust = new Set<CanonicalAgentContextTrust>([
    'system_derived',
    'user_context',
    'external_observation',
  ])
  if (!kinds.has(item.kind) || !trust.has(item.trust) || !item.content.trim()) return null
  return {
    kind: item.kind,
    trust: item.trust,
    content: item.content,
    refs: item.refs
      ? [...new Set(item.refs.map((ref) => ref.trim()).filter(Boolean))].slice(0, 100)
      : undefined,
    ...(item.delivery ? { delivery: item.delivery } : {}),
    ...(item.atomic === true ? { atomic: true } : {}),
  }
}

function verifiedFactItem(
  entry: CanonicalAgentVerifiedFactInput
): CanonicalAgentContextItem | null {
  const raw = typeof entry === 'string' ? { content: entry, ref: null } : entry
  const content = projectToolBrokerFactForModel(raw.content?.trim() ?? '')
  if (!content) return null
  const trust = raw.trust === 'system_derived' ? 'system_derived' : 'external_observation'
  const ref = raw.ref?.trim()
  const deliveryRef = raw.delivery?.id.trim()
  const sourcePageRef =
    deliveryRef && /^chat_transcript_page:[a-f0-9]{64}$/.test(deliveryRef) ? deliveryRef : null
  const refs = [ref, sourcePageRef].filter((value): value is string => Boolean(value))
  return {
    kind: trust === 'system_derived' ? 'verified_fact' : 'tool_result',
    trust,
    content,
    ...(refs.length > 0 ? { refs } : {}),
    ...(raw.delivery ? { delivery: raw.delivery } : {}),
  }
}

/**
 * Converts already verified, bounded runtime observations into prompt context.
 * It is intentionally not a retrieval or summarization engine: source owners
 * decide what enters the bundle, while this builder enforces trust labels and
 * deterministic token/character budgets before model execution.
 */
export class CanonicalAgentContextBuilder {
  build(input: {
    baseSystemPrompt: string
    verifiedFacts: readonly CanonicalAgentVerifiedFactInput[]
    contextItems?: readonly CanonicalAgentContextItem[]
    contextWindowTokens?: number | null
    deliveryManifestGeneration?: number
  }): CanonicalAgentContextBuildResult {
    const budget = resolveCanonicalAgentContextCharBudget(input.contextWindowTokens)
    let remaining = budget.maxTotalChars
    const items: CanonicalAgentContextItem[] = []
    let omittedItemCount = 0
    const omittedRefs: string[] = []
    const deliveryItems: CanonicalAgentContextDeliveryManifestItem[] = []
    const generation = input.deliveryManifestGeneration ?? 0

    const candidates: CanonicalAgentContextItem[] = [
      // Evidence fetched for *this* question leads the candidate list, so it is evicted
      // last. Atomic assertions are background context: when the budget runs out they are
      // the ones that must give way, not the tool results the run just paid for.
      ...input.verifiedFacts.flatMap((entry): CanonicalAgentContextItem[] => {
        if (isPairedNativeVerifiedFact(entry)) return []
        const item = verifiedFactItem(entry)
        return item ? [item] : []
      }),
      ...(input.contextItems ?? []).flatMap((item) => {
        const normalized = normalizeContextItem(item)
        return normalized ? [normalized] : []
      }),
    ]

    const deliveryItem = (
      candidate: CanonicalAgentContextItem,
      position: number,
      delivery: CanonicalAgentContextDeliveryState,
      reasonCode: string | null
    ): CanonicalAgentContextDeliveryManifestItem => ({
      id: contextDeliveryManifestItemId({
        generation,
        layer: 'prompt_delivery',
        sourceId:
          candidate.delivery?.id ??
          `${candidate.kind}\u0000${candidate.trust}\u0000${candidate.refs?.join('\u0000') ?? ''}\u0000${sha256(candidate.content)}`,
        position,
      }),
      generation,
      layer: 'prompt_delivery',
      delivery,
      refs: candidate.refs ?? [],
      reason_code: reasonCode,
      recovery:
        delivery === 'full'
          ? null
          : (candidate.delivery?.recovery ?? {
              kind: 'unavailable',
              code: 'REOPEN_DESCRIPTOR_UNAVAILABLE',
            }),
    })

    const omit = (candidate: CanonicalAgentContextItem, position: number): void => {
      omittedItemCount += 1
      for (const ref of candidate.refs ?? []) {
        if (!omittedRefs.includes(ref)) omittedRefs.push(ref)
      }
      deliveryItems.push(deliveryItem(candidate, position, 'omitted', 'CONTEXT_BUDGET_OMITTED'))
    }

    for (const [position, candidate] of candidates.entries()) {
      const allowance = Math.min(budget.maxItemChars, remaining)
      const contentLength = candidate.content.trim().length
      // An item that no longer fits whole and would be shredded below usefulness is dropped
      // as omitted, not rendered as a fragment carrying a trust label.
      if (
        items.length >= budget.maxContextItems ||
        (contentLength > allowance &&
          (candidate.atomic === true || allowance < MIN_USEFUL_ITEM_CHARS))
      ) {
        omit(candidate, position)
        continue
      }
      const bounded = truncate(candidate.content, allowance, candidate.refs?.[0])
      if (!bounded.content) {
        omit(candidate, position)
        continue
      }
      items.push({
        ...candidate,
        content: bounded.content,
      })
      deliveryItems.push(
        deliveryItem(
          candidate,
          position,
          bounded.truncated ? 'partial' : 'full',
          bounded.truncated ? 'CONTEXT_BUDGET_TRUNCATED' : null
        )
      )
      remaining -= bounded.content.length
    }

    const listedRefs = omittedRefs.slice(0, MAX_LISTED_OMITTED_REFS)
    const refLine = listedRefs.length
      ? `\nOmitted item refs (${listedRefs.length} of ${omittedRefs.length}): ${listedRefs.join(', ')}.`
      : ''
    const rendered = renderItems(items)
    const omission =
      omittedItemCount > 0
        ? `\n\n[CONTEXT BUDGET]\n${omittedItemCount} earlier evidence item(s) did not fit the context budget and were not injected. They are not retrievable in this turn. Treat any claim that would depend on them as unverified and say which part you could not check.${refLine}`
        : ''
    return {
      system_prompt: `${input.baseSystemPrompt}${rendered}${omission}`,
      items,
      omitted_item_count: omittedItemCount,
      omitted_refs: omittedRefs,
      char_budget: budget,
      estimated_char_count: input.baseSystemPrompt.length + rendered.length + omission.length,
      delivery_manifest: describeContextDelivery({
        generation,
        items: deliveryItems,
      }),
    }
  }
}

export const canonicalAgentContextBuilder = new CanonicalAgentContextBuilder()
