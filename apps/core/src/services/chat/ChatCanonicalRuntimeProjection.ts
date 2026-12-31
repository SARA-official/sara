import { getCanonicalRuntimeRunSessions, agentSessionScope } from '../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'

import { TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA } from '../../toolbroker/ToolBrokerPersistenceBudget'
import { ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA } from '../atomic-units/AtomicUnitCanonicalAgentInjectionDisclosure'
import { CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA } from '../../ai-employees/canonical/sources/chat/compaction'

export const CHAT_CANONICAL_RUNTIME_SCHEMA = 'sara.chat.canonical-runtime-state.v1' as const

export type ChatCanonicalRuntimeStatus =
  | 'active'
  | 'waiting_for_provider'
  | 'waiting_for_background'
  | 'needs_input'
  | 'partial'
  | 'cancel_requested'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'timed_out'

export interface ChatCanonicalRuntimeArtifact {
  kind: 'dossier' | 'candidate_set' | 'record' | 'broker_result'
  ref: string
  status: string | null
  label: string
}

export const CHAT_CONTROLLED_WRITE_PROPOSAL_SCHEMA =
  'sara.chat.controlled-write-proposal.v1' as const

export type ChatControlledWriteProposalStatus =
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'ambiguous'
  | 'cancelled'
  | 'expired'
  | 'stale'

type ChatControlledWritePreviewScalar = string | number | boolean | null
type ChatControlledWritePreviewValue =
  | ChatControlledWritePreviewScalar
  | ChatControlledWritePreviewValue[]
  | { [key: string]: ChatControlledWritePreviewValue }

export interface ChatControlledWriteProposal {
  schema: typeof CHAT_CONTROLLED_WRITE_PROPOSAL_SCHEMA
  id: string
  status: ChatControlledWriteProposalStatus
  risk: 'mutation' | 'destructive' | 'external'
  capability: {
    id: string
    version: string
  }
  target: {
    provider_key: string
    resource_key: string
    action_key: string
  }
  preview: {
    summary: string
    changes: Array<{
      field: string
      before?: ChatControlledWritePreviewValue
      after?: ChatControlledWritePreviewValue
    }>
    warnings: string[]
    affected_refs: string[]
  }
  proposal_hash: string
  command_id: string | null
  expires_at: string
  confirmed_at: string | null
  cancelled_at: string | null
  created_at: string
  updated_at: string
}

/**
 * What the turn's reads actually covered, in numbers rather than in prose.
 *
 * `coverage_gaps` carries whatever sentence an adapter wrote for the MODEL — useful, but written
 * for a reader who can follow a cursor, and only ever as good as the adapter's prose. These four
 * counts come off `tool_broker_run.coverage_json`, which is the Broker's own verdict on the read it
 * ran, so the disclosure the user sees no longer depends on the model relaying a warning or on an
 * adapter phrasing one (one read returned 20 of 147 wiki items and the answer
 * said nothing about the other 127).
 *
 * Present only when at least one read of the turn returned less than it matched. Absent is not
 * "complete": it is a turn that ran no incomplete read, which is the only claim these numbers make.
 */
export interface ChatCanonicalReadCoverage {
  /**
   * How many of the turn's reads were incomplete, counted per read family rather than per run row:
   * the pages of one corpus are one incomplete read, not one per page. Above 1 the turn covers more
   * than one corpus, and the counts below are a sum across all of them.
   */
  incomplete_read_count: number
  /** Records those reads delivered, deduplicated per page and summed. */
  returned_count: number
  /** Records those reads matched, per family the largest total seen. Never below `returned_count`. */
  examined_count: number
  /**
   * Records those reads matched and did not deliver, derived per family as examined minus returned.
   * Zero is a real value: the read is known to be incomplete but by an unstated amount.
   */
  omitted_count: number
}

/**
 * What the canonical-agent's verified-facts injection did on this turn (AU5 C13-a).
 *
 * The nine fields the injection service produces per turn, plus `enabled`. Until C13-a they were
 * discarded in the runtime loop, so "the cell ran and added three facts" and "the cell has never
 * been granted in this tenant" looked identical from the outside -- both were silence.
 *
 * Present whenever the turn recorded an injection run. Absent (`null` on the snapshot) means NO
 * such run was recorded, which is a different statement from "the injection added nothing": the
 * consumer must keep the two apart and never collapse either into "complete".
 */
export interface ChatCanonicalAtomicInjection {
  /** Whether the verified-facts bundle reached the prompt. */
  enabled: boolean
  /** The exact rollout cell that decided it, e.g. `au5.c11.canonical-agent-context.v1`. */
  rollout_cell_id: string
  /** The stage in effect: `disabled`, `canary_read`, `default`, `unavailable`, … */
  rollout_stage: string
  /** The governed decision revision the stage came from, or null when no decision exists. */
  rollout_decision_revision: string | null
  /** The reason code when the injection did not run, e.g. `ATOMIC_ROUTE_UNAVAILABLE`. */
  fallback_reason: string | null
  included_unit_count: number
  omitted_item_count: number
  omitted_unit_count: number
  /** Whether more verified facts exist beyond this turn's budget. The cursor itself never ships. */
  has_continuation: boolean
  /** The character cap actually applied to the bundle: `min(12_000, prompt_budget_chars * 0.25)`. */
  prompt_budget_cap_chars: number
}

export interface ChatCanonicalRuntimeNode {
  key: string
  type: string
  status: string
}

export interface ChatCanonicalReadCompaction {
  state: 'compacted'
  generation: number
  read_count: number
  source_count: number
  originals_retained: true
}

/** Whitelisted disclosure only: private working notes/proofs never belong in the Chat DTO. */
export function readCompactionDisclosure(value: unknown): ChatCanonicalReadCompaction | null {
  const row = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const counts = [row.generation, row.read_count, row.source_count]
  if (row.originals_retained !== true || !counts.every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) ||
      Number(row.generation) < 1 || Number(row.read_count) < 1 || Number(row.source_count) < 1) return null
  return { state: 'compacted', generation: row.generation as number, read_count: row.read_count as number,
    source_count: row.source_count as number, originals_retained: true }
}

export interface ChatCanonicalRuntimeSnapshot {
  schema: typeof CHAT_CANONICAL_RUNTIME_SCHEMA
  state: ChatCanonicalRuntimeStatus
  title: string
  detail: string | null
  semantic_progress_at: string | null
  updated_at: string
  capability: {
    id: string
    version: string
    adapter_key: string | null
    adapter_version: string | null
  }
  broker: {
    id: string
    status: string
    status_message: string | null
  } | null
  planner: {
    id: string
    status: string
    status_message: string | null
    budget_profile: string
    active_nodes: ChatCanonicalRuntimeNode[]
  } | null
  artifact: ChatCanonicalRuntimeArtifact | null
  coverage_gaps: string[]
  /** The turn's incomplete reads in numbers, or null when every read delivered what it matched. */
  read_coverage: ChatCanonicalReadCoverage | null
  /**
   * The canonical-agent verified-facts injection of this turn, or null when no injection run was
   * recorded for it. Null is "not recorded", never "nothing was omitted".
   */
  atomic_injection: ChatCanonicalAtomicInjection | null
  /** Null is no proven compaction marker, never a claim about completeness. */
  read_compaction: ChatCanonicalReadCompaction | null
  needs_input: {
    message: string
    node_key: string | null
  } | null
  partial: boolean
  cancellable: boolean
  write_proposals: ChatControlledWriteProposal[]
}

type JsonRecord = Record<string, unknown>

/** Coverage rows summed per turn. A turn with more reads than this is bounded, never silent. */
const MAX_READ_COVERAGE_RUNS = 32

const MAX_WRITE_PROPOSALS_PER_RUN = 8
const MAX_WRITE_PREVIEW_CHANGES = 20
const MAX_WRITE_PREVIEW_WARNINGS = 10
const MAX_WRITE_PREVIEW_REFS = 20
const MAX_WRITE_PREVIEW_VALUE_DEPTH = 4
const MAX_WRITE_PREVIEW_OBJECT_KEYS = 20
const MAX_WRITE_PREVIEW_ARRAY_ITEMS = 20
const REDACTED_PREVIEW_VALUE = '[redacted]'
const SENSITIVE_PREVIEW_TEXT =
  /\b(authorization|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|credential|cookie)\b\s*[:=]\s*([^\s,;]+)/gi
const BEARER_PREVIEW_TEXT = /\bbearer\s+[a-z0-9._~+/-]{8,}={0,2}/gi
const KEY_SHAPED_PREVIEW_TEXT = /\bsk-[a-z0-9_-]{16,}\b/gi
const JWT_SHAPED_PREVIEW_TEXT = /\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi

const SENSITIVE_PREVIEW_KEYS = new Set([
  'access_token',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'connection_id',
  'cookie',
  'credential',
  'credentials',
  'header',
  'headers',
  'mechanics',
  'password',
  'provider_payload',
  'refresh_token',
  'secret',
  'token',
])

const WRITE_PROPOSAL_STATUSES = new Set<ChatControlledWriteProposalStatus>([
  'awaiting_confirmation',
  'confirmed',
  'executing',
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
  'expired',
  'stale',
])

const WRITE_PROPOSAL_RISKS = new Set<ChatControlledWriteProposal['risk']>([
  'mutation',
  'destructive',
  'external',
])

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizedPreviewKey(value: string): string {
  return value.trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')
}

function isSensitivePreviewKey(value: string): boolean {
  const normalized = normalizedPreviewKey(value)
  if (SENSITIVE_PREVIEW_KEYS.has(normalized)) return true
  return [...SENSITIVE_PREVIEW_KEYS].some((key) => normalized.endsWith(`_${key}`))
}

function redactSensitivePreviewText(value: string): string {
  return value
    .replace(BEARER_PREVIEW_TEXT, 'Bearer [redacted]')
    .replace(SENSITIVE_PREVIEW_TEXT, '$1=[redacted]')
    .replace(KEY_SHAPED_PREVIEW_TEXT, '[redacted]')
    .replace(JWT_SHAPED_PREVIEW_TEXT, '[redacted]')
}

function boundedPreviewValue(
  value: unknown,
  depth = 0,
  fieldName?: string
): ChatControlledWritePreviewValue {
  if (fieldName && isSensitivePreviewKey(fieldName)) return REDACTED_PREVIEW_VALUE
  if (depth >= MAX_WRITE_PREVIEW_VALUE_DEPTH) return '[truncated]'
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') return redactSensitivePreviewText(value).slice(0, 2_000)
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_WRITE_PREVIEW_ARRAY_ITEMS)
      .map((item) => boundedPreviewValue(item, depth + 1))
  }
  if (!isRecord(value)) return String(value).slice(0, 2_000)

  const output: Record<string, ChatControlledWritePreviewValue> = {}
  for (const [rawKey, nested] of Object.entries(value).slice(0, MAX_WRITE_PREVIEW_OBJECT_KEYS)) {
    const key = rawKey.slice(0, 180)
    output[key] = isSensitivePreviewKey(key)
      ? REDACTED_PREVIEW_VALUE
      : boundedPreviewValue(nested, depth + 1, key)
  }
  return output
}

function safeTimestamp(value: unknown): string | null {
  return iso(value instanceof Date || typeof value === 'string' ? value : null)
}

function safeRequiredTimestamp(value: unknown): string | null {
  return safeTimestamp(value)
}

function isMissingControlledWriteTable(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (isRecord(current)) {
      if (current.code === '42P01') return true
      const message = stringValue(current.message)?.toLowerCase() ?? ''
      if (
        message.includes('tool_broker_write_proposal') &&
        (message.includes('does not exist') || message.includes('undefined table'))
      ) {
        return true
      }
      current = current.cause
      continue
    }
    break
  }
  return false
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function latestIso(...values: Array<Date | string | null | undefined>): string | null {
  const timestamps = values
    .map(iso)
    .filter((value): value is string => Boolean(value))
    .sort()
  return timestamps.at(-1) ?? null
}

function boundedStrings(value: unknown, limit = 8): string[] {
  if (!Array.isArray(value)) return []
  const output: string[] = []
  for (const item of value) {
    const text = stringValue(item)
    if (!text || output.includes(text)) continue
    output.push(text.slice(0, 300))
    if (output.length >= limit) break
  }
  return output
}

function boundedWritePreview(value: unknown): ChatControlledWriteProposal['preview'] {
  const preview = isRecord(value) ? value : {}
  const changes = Array.isArray(preview.changes) ? preview.changes : []
  const safeChanges: ChatControlledWriteProposal['preview']['changes'] = []

  for (const item of changes.slice(0, MAX_WRITE_PREVIEW_CHANGES)) {
    if (!isRecord(item)) continue
    const field = stringValue(item.field)?.slice(0, 180)
    if (!field) continue
    const change: ChatControlledWriteProposal['preview']['changes'][number] = { field }
    if ('before' in item) change.before = boundedPreviewValue(item.before, 0, field)
    if ('after' in item) change.after = boundedPreviewValue(item.after, 0, field)
    safeChanges.push(change)
  }

  return {
    summary: redactSensitivePreviewText(
      stringValue(preview.summary) ?? 'Review the proposed external change.'
    ).slice(0, 2_000),
    changes: safeChanges,
    warnings: boundedStrings(preview.warnings, MAX_WRITE_PREVIEW_WARNINGS).map((value) =>
      redactSensitivePreviewText(value).slice(0, 500)
    ),
    affected_refs: boundedStrings(preview.affected_refs, MAX_WRITE_PREVIEW_REFS).map((value) =>
      redactSensitivePreviewText(value).slice(0, 300)
    ),
  }
}

function writeProposalFromRow(row: any): ChatControlledWriteProposal | null {
  const id = stringValue(row.proposal_id)
  const status = stringValue(row.proposal_status) as ChatControlledWriteProposalStatus | null
  const risk = stringValue(row.risk_class) as ChatControlledWriteProposal['risk'] | null
  const capabilityId = stringValue(row.capability_id)
  const capabilityVersion = stringValue(row.capability_version)
  const providerKey = stringValue(row.provider_key)
  const resourceKey = stringValue(row.resource_key)
  const actionKey = stringValue(row.action_key)
  const proposalHash = stringValue(row.proposal_hash)
  const expiresAt = safeRequiredTimestamp(row.expires_at)
  const createdAt = safeRequiredTimestamp(row.created_at)
  const updatedAt = safeRequiredTimestamp(row.updated_at)

  if (
    !id ||
    !status ||
    !WRITE_PROPOSAL_STATUSES.has(status) ||
    !risk ||
    !WRITE_PROPOSAL_RISKS.has(risk) ||
    !capabilityId ||
    !capabilityVersion ||
    !providerKey ||
    !resourceKey ||
    !actionKey ||
    !proposalHash ||
    !/^[a-f0-9]{64}$/.test(proposalHash) ||
    !expiresAt ||
    !createdAt ||
    !updatedAt
  ) {
    return null
  }

  return {
    schema: CHAT_CONTROLLED_WRITE_PROPOSAL_SCHEMA,
    id,
    status,
    risk,
    capability: {
      id: capabilityId.slice(0, 220),
      version: capabilityVersion.slice(0, 120),
    },
    target: {
      provider_key: providerKey.slice(0, 160),
      resource_key: resourceKey.slice(0, 180),
      action_key: actionKey.slice(0, 180),
    },
    preview: boundedWritePreview(row.preview_json),
    proposal_hash: proposalHash,
    command_id: stringValue(row.command_id),
    expires_at: expiresAt,
    confirmed_at: safeTimestamp(row.confirmed_at),
    cancelled_at: safeTimestamp(row.cancelled_at),
    created_at: createdAt,
    updated_at: updatedAt,
  }
}

function coverageGaps(...values: unknown[]): string[] {
  const output: string[] = []
  for (const value of values) {
    if (!isRecord(value)) continue
    const candidates = [
      value.coverage_gaps,
      value.gaps,
      value.limitations,
      isRecord(value.coverage) ? value.coverage.gaps : null,
    ]
    for (const candidate of candidates) {
      for (const gap of boundedStrings(candidate)) {
        if (!output.includes(gap)) output.push(gap)
        if (output.length >= 8) return output
      }
    }
  }
  return output
}

function countValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

/**
 * One run row's coverage, with the identity that says which read it belongs to.
 *
 * The coverage object alone cannot tell two pages of one corpus apart from two unrelated reads, and
 * that distinction decides whether the turn's numbers add up or double-count. The capability sits
 * on the run row rather than inside `coverage_json`, so it is carried alongside it.
 */
export interface ChatReadCoverageRun {
  capability_id?: string | null
  capability_version?: string | null
  adapter_key?: string | null
  coverage: unknown
}

/**
 * A read family: the run rows that read the same corpus through the same capability.
 *
 * `provider_page` tells the pages within it apart, so a retried page is counted once and two pages
 * of one 147-item corpus report a total of 147 rather than 294.
 */
interface ReadFamily {
  scope: string | null
  /** The newest row of the family: the page that spoke last about completeness. */
  lastRow: JsonRecord
  /** `returned_count` per distinct `provider_page`; the newest row of a page wins. */
  returnedByPage: Map<string, number>
  examined: number
  /** A row stated a corpus larger than its own page, so `examined` is a real total. */
  corpusTotalKnown: boolean
}

/*
 * The scope a relevance-ranked search writes. `InternalCapabilityExecutors.buildReadResult` emits
 * `requested_window` for an enumerating page read, `record_scope` for a single record, and
 * `search_scope` for a ranked candidate pool. In a ranked search `examined_count` is that pool and
 * `omitted_count` is everything the ranking did not pick, so counting it the same way would print
 * "10 of 200, 190 not read" under every complete search. A ranked search is therefore never called
 * incomplete by its own counts, and never contributes a corpus total.
 */
const RANKED_SEARCH_SCOPE = 'search_scope'

/** Pages of one family are told apart by `provider_page`; a row without one is its own page. */
function pageKey(coverage: JsonRecord, index: number): string {
  const page = countValue(coverage.provider_page)
  return page === null ? `row:${index}` : `page:${page}`
}

function familyKey(
  run: ChatReadCoverageRun,
  coverage: JsonRecord,
  examined: number,
  page: string
): string {
  /*
   * A row that carries no `provider_page` is indistinguishable from any other page-less row by the
   * fields above, and page-less coverage is the common case: document retrieval, email retrieval
   * and workspace read all emit it. Two UNRELATED partial reads of equally sized corpora therefore
   * merged into one family, `pageKey` handed them `row:0`/`row:1`, and their `returned_count`s
   * summed against the single shared total until the family proved "complete" and was dropped --
   * two 13-of-25 reads disclosed nothing at all. A page-less row is its own family instead. That
   * costs the merge of a retried page-less read, which over-discloses; the wrong merge understated
   * the omission, which rule 1 does not allow.
   */
  const pageless = countValue(coverage.provider_page) === null
  return [
    stringValue(run.capability_id) ?? '',
    stringValue(run.capability_version) ?? '',
    stringValue(run.adapter_key) ?? '',
    stringValue(coverage.scope) ?? '',
    stringValue(isRecord(coverage.provider_sort) ? coverage.provider_sort.expression : null) ?? '',
    countValue(coverage.provider_page_size) ?? '',
    /*
     * The corpus total belongs to the identity. Two pages of one corpus repeat it and merge; two
     * different corpora almost always differ and stay apart. When a total shifts mid-turn the
     * family splits and the turn falls back to the count-free sentence, which is the safe
     * direction: a split over-discloses, a wrong merge would understate the omission.
     */
    examined,
    pageless ? page : '',
  ].join(' ')
}

/**
 * The turn's incomplete reads, counted off the Broker's own coverage rows.
 *
 * Rows are grouped into read families first. Within a family `examined_count` is the corpus TOTAL
 * restated by every page (`InternalCapabilityExecutors`: `examined_count: result.page_info.total`)
 * and `omitted_count` is recomputed against that total per page, so summing the rows would report
 * two pages of a 147-item corpus as "85 of 294, 209 not read". A family therefore takes the largest
 * total it saw, sums what its distinct pages delivered, and derives the omission from those two.
 *
 * A family is incomplete when its pages together delivered less than the corpus holds, or when its
 * LAST page still says more exists (`status: 'partial'`, `completeness: 'partial'`, `has_more`) and
 * the pages cannot prove they covered the corpus. The last page decides, because a later page that
 * completes the read must not leave the first page's row claiming a truncation. `has_more: true`
 * next to `omitted_count: 0` is a measured shape: it is disclosed without a count rather than not
 * at all.
 *
 * `examined_count` is raised to `returned + omitted` when a row reports less, so the sentence
 * "X of Y, Z not read" can never subtract to a different number than the one it states.
 */
export function readCoverageFromRuns(runs: ChatReadCoverageRun[]): ChatCanonicalReadCoverage | null {
  const families = new Map<string, ReadFamily>()

  for (const [index, run] of runs.entries()) {
    const coverage = run.coverage
    if (!isRecord(coverage)) continue
    const returnedCount = countValue(coverage.returned_count)
    if (returnedCount === null) continue
    const examinedCount = countValue(coverage.examined_count) ?? returnedCount
    const omittedCount =
      countValue(coverage.omitted_count) ?? Math.max(0, examinedCount - returnedCount)
    const rowExamined = Math.max(examinedCount, returnedCount + omittedCount)
    const page = pageKey(coverage, index)
    const key = familyKey(run, coverage, rowExamined, page)

    const family = families.get(key)
    if (!family) {
      families.set(key, {
        scope: stringValue(coverage.scope),
        lastRow: coverage,
        returnedByPage: new Map([[page, returnedCount]]),
        examined: rowExamined,
        corpusTotalKnown: rowExamined > returnedCount,
      })
      continue
    }
    /* Run rows arrive newest first, so the family's first row is the page that spoke last. */
    if (!family.returnedByPage.has(page)) family.returnedByPage.set(page, returnedCount)
    family.examined = Math.max(family.examined, rowExamined)
    family.corpusTotalKnown = family.corpusTotalKnown || rowExamined > returnedCount
  }

  let incompleteReadCount = 0
  let returned = 0
  let examined = 0
  let omitted = 0

  for (const family of families.values()) {
    const rankedSearch = family.scope === RANKED_SEARCH_SCOPE
    const delivered = [...family.returnedByPage.values()].reduce((sum, value) => sum + value, 0)
    /* A ranked search states a candidate pool, not a corpus, so it reports no total of its own. */
    const familyExamined = rankedSearch ? delivered : Math.max(family.examined, delivered)
    const familyOmitted = Math.max(0, familyExamined - delivered)
    const saysMore =
      family.lastRow.status === 'partial' ||
      family.lastRow.completeness === 'partial' ||
      family.lastRow.has_more === true
    const provedComplete = family.corpusTotalKnown && !rankedSearch && delivered >= family.examined
    if (familyOmitted === 0 && (!saysMore || provedComplete)) continue

    incompleteReadCount += 1
    returned += delivered
    examined += familyExamined
    omitted += familyOmitted
  }

  if (incompleteReadCount === 0) return null
  return {
    incomplete_read_count: incompleteReadCount,
    returned_count: returned,
    examined_count: examined,
    omitted_count: omitted,
  }
}

/**
 * The injection envelope read back off one run's `coverage_json` (AU5 C13-a).
 *
 * A WHITELIST projection, exactly like `serializeToolBrokerRun`: the ten named fields are copied by
 * name and everything else the row carries is dropped, so a future writer cannot widen this
 * response by writing more into the column. `continuation_ref` is deliberately reduced to a
 * boolean -- a reader is owed the fact that more exists, never an opaque cursor.
 *
 * Returns null for any row that is not an injection row, which is how the projection tells the
 * injection run apart from the semantic-read run recorded on the same channel.
 */
export function atomicInjectionFromCoverage(value: unknown): ChatCanonicalAtomicInjection | null {
  if (!isRecord(value)) return null
  if (value.schema !== ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA) return null

  const cellId = stringValue(value.rollout_cell_id)
  if (!cellId) return null

  return {
    enabled: value.enabled === true,
    rollout_cell_id: cellId,
    rollout_stage: stringValue(value.rollout_stage) ?? 'unavailable',
    rollout_decision_revision: stringValue(value.rollout_decision_revision),
    fallback_reason: stringValue(value.fallback_reason),
    included_unit_count: countValue(value.included_unit_count) ?? 0,
    omitted_item_count: countValue(value.omitted_item_count) ?? 0,
    omitted_unit_count: countValue(value.omitted_unit_count) ?? 0,
    has_continuation: Boolean(stringValue(value.continuation_ref)),
    prompt_budget_cap_chars: countValue(value.prompt_budget_cap_chars) ?? 0,
  }
}

function adapterLimitations(value: unknown): string[] {
  if (!isRecord(value) || !isRecord(value.result) || !isRecord(value.result.read_adapter_meta)) {
    return []
  }
  const limitations = value.result.read_adapter_meta.limitations
  if (!Array.isArray(limitations)) return []

  const output: string[] = []
  for (const limitation of limitations) {
    if (typeof limitation !== 'string' || !limitation.trim() || output.includes(limitation)) {
      continue
    }
    output.push(limitation)
  }
  return output
}

const ARTIFACT_KEYS = [
  'dossier_ref',
  'candidate_set_ref',
  'result_artifact_ref',
  'artifact_ref',
  'record_ref',
] as const

function findArtifactRef(value: unknown, depth = 0): { key: string; ref: string } | null {
  if (!isRecord(value) || depth > 3) return null
  for (const key of ARTIFACT_KEYS) {
    const ref = stringValue(value[key])
    if (ref) return { key, ref }
  }
  for (const nested of Object.values(value)) {
    const found = findArtifactRef(nested, depth + 1)
    if (found) return found
  }
  return null
}

function buildArtifact(broker: any, planner: any | null): ChatCanonicalRuntimeArtifact | null {
  const plannerResult = planner?.final_result_json ?? planner?.partial_result_json
  const found = findArtifactRef(broker.result_json) ?? findArtifactRef(plannerResult)
  if (found) {
    const kind =
      found.key === 'dossier_ref'
        ? 'dossier'
        : found.key === 'candidate_set_ref'
          ? 'candidate_set'
          : found.key === 'record_ref'
            ? 'record'
            : 'broker_result'
    const label =
      kind === 'dossier'
        ? 'Evidence dossier'
        : kind === 'candidate_set'
          ? 'Candidate set'
          : kind === 'record'
            ? 'Connected record'
            : 'Result artifact'
    const source = isRecord(broker.result_json) ? broker.result_json : {}
    return {
      kind,
      ref: found.ref.slice(0, 500),
      status: stringValue(source.dossier_status) ?? stringValue(source.status),
      label,
    }
  }

  const persistencePartial = isPersistencePartialEnvelope(broker.result_json)
  if (broker.result_json != null && ['partial', 'completed'].includes(broker.status)) {
    return {
      kind: 'broker_result',
      ref: `tool_broker_run:${broker.id}`,
      status: persistencePartial ? 'partial' : broker.status,
      label: 'Broker result',
    }
  }
  return null
}

function isPersistencePartialEnvelope(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.schema === TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA &&
    value.status === 'partial' &&
    value.partial === true
  )
}

function resolveState(
  brokerStatus: string,
  plannerStatus: string | null,
  brokerResult: unknown
): ChatCanonicalRuntimeStatus {
  if (brokerStatus === 'cancel_requested' || plannerStatus === 'cancel_requested') {
    return 'cancel_requested'
  }
  if (brokerStatus === 'cancelled' || plannerStatus === 'cancelled') return 'cancelled'
  if (plannerStatus === 'waiting_for_user') return 'needs_input'
  if (brokerStatus === 'failed' || plannerStatus === 'failed') return 'failed'
  if (brokerStatus === 'timed_out' || plannerStatus === 'timed_out') return 'timed_out'
  if (brokerStatus === 'partial' || plannerStatus === 'partial') return 'partial'
  if (brokerStatus === 'completed' && isPersistencePartialEnvelope(brokerResult)) return 'partial'
  if (brokerStatus === 'completed') return 'completed'
  if (plannerStatus === 'waiting_for_background') return 'waiting_for_background'
  if (brokerStatus === 'waiting_for_provider') return 'waiting_for_provider'
  return 'active'
}

function presentation(state: ChatCanonicalRuntimeStatus): {
  title: string
  fallback: string | null
} {
  switch (state) {
    case 'needs_input':
      return {
        title: 'SARA needs your input',
        fallback: 'The current tool run is waiting for a clarification.',
      }
    case 'partial':
      return {
        title: 'SARA finished with partial results',
        fallback: 'Usable results are available with explicit coverage gaps.',
      }
    case 'cancel_requested':
      return { title: 'SARA is stopping this work', fallback: 'Cancellation has been requested.' }
    case 'cancelled':
      return { title: 'SARA stopped this work', fallback: 'The tool run was cancelled.' }
    case 'completed':
      return { title: 'SARA completed the tool work', fallback: 'The result artifact is ready.' }
    case 'failed':
      return {
        title: 'SARA could not complete the tool work',
        fallback: 'The canonical tool run failed.',
      }
    case 'timed_out':
      return {
        title: 'SARA stopped after the tool deadline',
        fallback: 'The tool run reached its deadline.',
      }
    case 'waiting_for_provider':
      return {
        title: 'SARA is waiting for the connected system',
        fallback: 'The provider request is still active.',
      }
    case 'waiting_for_background':
      return {
        title: 'SARA is continuing in the background',
        fallback: 'Background work is still active.',
      }
    default:
      return { title: 'SARA is working with connected data', fallback: null }
  }
}

function inputMessage(event: any, planner: any): string | null {
  const detail = isRecord(event?.safe_detail_json) ? event.safe_detail_json : {}
  for (const key of ['question', 'prompt', 'message', 'detail', 'instruction']) {
    const value = stringValue(detail[key])
    if (value) return value.slice(0, 1_000)
  }
  return stringValue(planner?.status_message)?.slice(0, 1_000) ?? null
}

function proposalOnlyState(proposal: ChatControlledWriteProposal): ChatCanonicalRuntimeStatus {
  switch (proposal.status) {
    case 'awaiting_confirmation':
    case 'confirmed':
      return 'needs_input'
    case 'executing':
      return 'active'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
    case 'ambiguous':
    case 'expired':
    case 'stale':
      return 'failed'
    case 'succeeded':
      return 'completed'
  }
}

function buildProposalOnlySnapshot(
  proposals: ChatControlledWriteProposal[]
): ChatCanonicalRuntimeSnapshot | null {
  const proposal = proposals[0]
  if (!proposal) return null
  const state = proposalOnlyState(proposal)
  const title =
    proposal.status === 'awaiting_confirmation'
      ? 'SARA prepared a change for review'
      : proposal.status === 'confirmed'
        ? 'The approved change is ready to run'
        : proposal.status === 'succeeded'
          ? 'SARA completed the approved change'
          : proposal.status === 'cancelled'
            ? 'SARA cancelled the proposed change'
            : proposal.status === 'executing'
              ? 'SARA is applying the approved change'
              : 'SARA could not apply the proposed change'

  return {
    schema: CHAT_CANONICAL_RUNTIME_SCHEMA,
    state,
    title,
    detail: proposal.preview.summary,
    semantic_progress_at: proposal.updated_at,
    updated_at: proposal.updated_at,
    capability: {
      id: proposal.capability.id,
      version: proposal.capability.version,
      adapter_key: null,
      adapter_version: null,
    },
    broker: null,
    planner: null,
    artifact: null,
    coverage_gaps: [],
    read_coverage: null,
    atomic_injection: null,
    read_compaction: null,
    needs_input:
      proposal.status === 'awaiting_confirmation' || proposal.status === 'confirmed'
        ? {
            message:
              proposal.status === 'confirmed'
                ? 'The change is approved. Run it now or cancel it.'
                : 'Review the proposed change before confirming or cancelling it.',
            node_key: null,
          }
        : null,
    partial: false,
    cancellable: false,
    write_proposals: proposals,
  }
}

export class ChatCanonicalRuntimeProjectionService {
  constructor(private readonly db: Kysely<any>) {}

  private async loadControlledWriteProposals(input: {
    tenantId: string
    agentSessionRunIds: string[]
  }): Promise<Map<string, ChatControlledWriteProposal[]>> {
    if (input.agentSessionRunIds.length === 0) return new Map()
    const requestedRunIds = new Set(input.agentSessionRunIds)

    let rows: any[]
    try {
      rows = await (this.db as any)
        .selectFrom('tool_broker_write_proposal as proposal')
        .leftJoin('tool_broker_write_command as command', (join: any) =>
          join
            .onRef('command.tenant_id', '=', 'proposal.tenant_id')
            .onRef('command.proposal_id', '=', 'proposal.id')
        )
        .select([
          'proposal.id as proposal_id',
          'proposal.status as proposal_status',
          'proposal.risk_class',
          'proposal.capability_id',
          'proposal.capability_version',
          'proposal.provider_key',
          'proposal.resource_key',
          'proposal.action_key',
          'proposal.preview_json',
          'proposal.proposal_hash',
          'proposal.expires_at',
          'proposal.confirmed_at',
          'proposal.cancelled_at',
          'proposal.created_at',
          'proposal.updated_at',
          'command.id as command_id',
          sql<string>`proposal.origin_json ->> 'agent_session_run_id'`.as('agent_session_run_id'),
        ])
        .where('proposal.tenant_id', '=', input.tenantId)
        .where(
          sql<string>`proposal.origin_json ->> 'agent_session_run_id'`,
          'in',
          input.agentSessionRunIds
        )
        .orderBy('proposal.created_at', 'desc')
        .execute()
    } catch (error) {
      if (isMissingControlledWriteTable(error)) return new Map()
      throw error
    }

    const proposalsByRunId = new Map<string, ChatControlledWriteProposal[]>()
    for (const row of rows) {
      const runId = stringValue(row.agent_session_run_id)
      if (!runId || !requestedRunIds.has(runId)) continue
      const proposal = writeProposalFromRow(row)
      if (!proposal) continue
      const current = proposalsByRunId.get(runId) ?? []
      if (current.length >= MAX_WRITE_PROPOSALS_PER_RUN) continue
      if (current.some((item) => item.id === proposal.id)) continue
      current.push(proposal)
      proposalsByRunId.set(runId, current)
    }
    return proposalsByRunId
  }

  async loadMany(input: {
    tenantId: string
    agentSessionRunIds: string[]
  }): Promise<Map<string, ChatCanonicalRuntimeSnapshot>> {
    const runIds = [...new Set(input.agentSessionRunIds.filter(Boolean))]
    if (runIds.length === 0) return new Map()

    const writeProposalsByRunId = await this.loadControlledWriteProposals({
      tenantId: input.tenantId,
      agentSessionRunIds: runIds,
    })

    const compactedReadsByRun = new Map<string, ChatCanonicalReadCompaction>()
    // The checkpoint that a run wrote names that run in `origin_run_id`. Resolve the runs' sessions
    // first and read each session's checkpoints once, filtered by origin run. (Joining every block
    // of a session to every run of the session, then filtering, re-scanned the session's blocks
    // once per run: 3 s for 200 runs of one long thread.)
    const sessionRuns = await getCanonicalRuntimeRunSessions(agentSessionScope(input.tenantId, this.db), runIds)
    const sessionByRunId = new Map(sessionRuns.map((run) => [String(run.id), String(run.session_id)]))
    const sessionIds = [...new Set(sessionByRunId.values())]
    const checkpointRows = sessionIds.length === 0 ? [] : await this.db.selectFrom('agent_session_context_block as block')
      .select(['block.session_id', 'block.generation',
        sql<string>`block.metadata->>'origin_run_id'`.as('run_id'),
        sql<unknown>`block.metadata->'compacted_read_count'`.as('read_count'),
        sql<unknown>`block.metadata->'compacted_source_count'`.as('source_count'),
        sql<boolean>`block.metadata->'original_bodies_retained' = 'true'::jsonb`.as('originals_retained')])
      .where('block.tenant_id', '=', input.tenantId).where('block.session_id', 'in', sessionIds)
      .where('block.block_type', 'in', ['transcript_summary', 'conversation_compact'])
      .where(sql<boolean>`block.metadata->>'schema' = ${CANONICAL_AGENT_CHAT_COMPACTION_CHECKPOINT_SCHEMA}`)
      .where(sql<boolean>`block.metadata->>'read_summary_kind' in ('model_written', 'read_reference')`)
      .where(sql<boolean>`block.metadata->>'origin_run_id' in (${sql.join(runIds.map((id) => sql`${id}`))})`)
      .orderBy('block.generation', 'desc').execute()
    const checkpoints = checkpointRows.filter((row) => sessionByRunId.get(String(row.run_id)) === String(row.session_id))
    for (const checkpoint of checkpoints) {
      const disclosure = readCompactionDisclosure(checkpoint)
      if (disclosure && checkpoint.run_id && runIds.includes(checkpoint.run_id) && !compactedReadsByRun.has(checkpoint.run_id)) {
        compactedReadsByRun.set(checkpoint.run_id, disclosure)
      }
    }

    const brokerRows = await (this.db as any)
      .selectFrom('tool_broker_run')
      .select([
        'id',
        'agent_session_run_id',
        'capability_id',
        'capability_version',
        'adapter_key',
        'adapter_version',
        'status',
        'status_message',
        'result_json',
        'coverage_json',
        'semantic_progress_at',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('agent_session_run_id', 'in', runIds)
      .orderBy('created_at', 'desc')
      .execute()

    const brokerByAgentRun = new Map<string, any>()
    /*
     * Every run of the turn, not only the newest one the rest of this snapshot describes. A turn
     * that read three times and truncated the first one is still a turn whose answer was built on
     * an incomplete read, and keeping only the last row is what let that disappear.
     */
    const coverageRowsByAgentRun = new Map<string, ChatReadCoverageRun[]>()
    const atomicInjectionByAgentRun = new Map<string, ChatCanonicalAtomicInjection>()
    /*
     * AU5 C13-a. The injection run is prompt COMPOSITION, not a read, so it is kept out of the
     * incomplete-read arithmetic entirely and it does not describe the turn's runtime state while
     * any real run exists. It still has to be able to stand alone: on a turn where the cell is
     * disabled there is no other Broker run at all, and dropping the row would delete exactly the
     * disclosure the disabled path exists to make. Rows arrive newest first, so a real run may
     * still be ahead of us here -- the fallback is resolved after the loop, not inside it.
     */
    const injectionOnlyBrokerByAgentRun = new Map<string, any>()
    for (const broker of brokerRows) {
      if (!broker.agent_session_run_id) continue
      const injection = atomicInjectionFromCoverage(broker.coverage_json)
      if (injection) {
        if (!atomicInjectionByAgentRun.has(broker.agent_session_run_id)) {
          atomicInjectionByAgentRun.set(broker.agent_session_run_id, injection)
        }
        if (!injectionOnlyBrokerByAgentRun.has(broker.agent_session_run_id)) {
          injectionOnlyBrokerByAgentRun.set(broker.agent_session_run_id, broker)
        }
        continue
      }
      const coverageRows = coverageRowsByAgentRun.get(broker.agent_session_run_id) ?? []
      if (coverageRows.length < MAX_READ_COVERAGE_RUNS) {
        coverageRows.push({
          capability_id: broker.capability_id ?? null,
          capability_version: broker.capability_version ?? null,
          adapter_key: broker.adapter_key ?? null,
          coverage: broker.coverage_json,
        })
        coverageRowsByAgentRun.set(broker.agent_session_run_id, coverageRows)
      }
      if (brokerByAgentRun.has(broker.agent_session_run_id)) continue
      brokerByAgentRun.set(broker.agent_session_run_id, broker)
    }
    for (const [agentRunId, broker] of injectionOnlyBrokerByAgentRun) {
      if (!brokerByAgentRun.has(agentRunId)) brokerByAgentRun.set(agentRunId, broker)
    }
    const brokerIds = [...brokerByAgentRun.values()].map((broker) => broker.id)
    if (brokerIds.length === 0) {
      const proposalOnlySnapshots = new Map<string, ChatCanonicalRuntimeSnapshot>()
      for (const [agentRunId, proposals] of writeProposalsByRunId) {
        const snapshot = buildProposalOnlySnapshot(proposals)
        if (snapshot) proposalOnlySnapshots.set(agentRunId, snapshot)
      }
      return proposalOnlySnapshots
    }

    const plannerRows = await (this.db as any)
      .selectFrom('workplanner_run')
      .select([
        'id',
        'parent_broker_run_id',
        'status',
        'status_message',
        'budget_profile',
        'partial_result_json',
        'final_result_json',
        'coverage_json',
        'semantic_progress_at',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('parent_broker_run_id', 'in', brokerIds)
      .orderBy('created_at', 'desc')
      .execute()

    const plannerByBroker = new Map<string, any>()
    for (const planner of plannerRows) {
      if (!planner.parent_broker_run_id || plannerByBroker.has(planner.parent_broker_run_id))
        continue
      plannerByBroker.set(planner.parent_broker_run_id, planner)
    }
    const plannerIds = [...plannerByBroker.values()].map((planner) => planner.id)

    const [nodeRows, eventRows] =
      plannerIds.length > 0
        ? await Promise.all([
            (this.db as any)
              .selectFrom('workplanner_node')
              .select(['run_id', 'node_key', 'node_type', 'status', 'updated_at'])
              .where('tenant_id', '=', input.tenantId)
              .where('run_id', 'in', plannerIds)
              .where('status', 'in', [
                'queued',
                'running',
                'retry_scheduled',
                'waiting_for_background',
                'waiting_for_user',
              ])
              .orderBy('updated_at', 'desc')
              .execute(),
            (this.db as any)
              .selectFrom('workplanner_event')
              .select([
                'run_id',
                'node_id',
                'event_type',
                'status',
                'safe_detail_json',
                'created_at',
              ])
              .where('tenant_id', '=', input.tenantId)
              .where('run_id', 'in', plannerIds)
              .where((eb: any) =>
                eb.or([
                  eb('status', '=', 'waiting_for_user'),
                  eb('event_type', '=', 'workplanner.node.needs_input'),
                ])
              )
              .orderBy('created_at', 'desc')
              .execute(),
          ])
        : [[], []]

    const nodesByPlanner = new Map<string, ChatCanonicalRuntimeNode[]>()
    for (const node of nodeRows) {
      const current = nodesByPlanner.get(node.run_id) ?? []
      if (current.length >= 6) continue
      current.push({ key: node.node_key, type: node.node_type, status: node.status })
      nodesByPlanner.set(node.run_id, current)
    }
    const inputEventByPlanner = new Map<string, any>()
    for (const event of eventRows) {
      if (!inputEventByPlanner.has(event.run_id)) inputEventByPlanner.set(event.run_id, event)
    }

    const snapshots = new Map<string, ChatCanonicalRuntimeSnapshot>()
    for (const [agentRunId, broker] of brokerByAgentRun) {
      const planner = plannerByBroker.get(broker.id) ?? null
      const brokerState = resolveState(broker.status, planner?.status ?? null, broker.result_json)
      const proposals = writeProposalsByRunId.get(agentRunId) ?? []
      const readCoverage = readCoverageFromRuns(coverageRowsByAgentRun.get(agentRunId) ?? [])
      const proposalSnapshot = buildProposalOnlySnapshot(proposals)
      const brokerStillActive = [
        'active',
        'waiting_for_provider',
        'waiting_for_background',
        'cancel_requested',
      ].includes(brokerState)
      const proposalOverlay = proposalSnapshot && !brokerStillActive ? proposalSnapshot : null
      const state = proposalOverlay?.state ?? brokerState
      const copy = presentation(state)
      const needsInputMessage =
        proposalOverlay?.needs_input?.message ??
        (state === 'needs_input'
          ? (inputMessage(inputEventByPlanner.get(planner?.id), planner) ?? copy.fallback)
          : null)
      const semanticProgressAt = latestIso(
        broker.semantic_progress_at,
        planner?.semantic_progress_at
      )
      const updatedAt =
        latestIso(broker.updated_at, planner?.updated_at, proposals[0]?.updated_at) ??
        new Date().toISOString()
      snapshots.set(agentRunId, {
        schema: CHAT_CANONICAL_RUNTIME_SCHEMA,
        state,
        title: proposalOverlay?.title ?? copy.title,
        detail:
          proposalOverlay?.detail ??
          needsInputMessage ??
          stringValue(planner?.status_message) ??
          stringValue(broker.status_message) ??
          copy.fallback,
        semantic_progress_at: semanticProgressAt,
        updated_at: updatedAt,
        capability:
          proposalOverlay?.capability ??
          ({
            id: broker.capability_id,
            version: broker.capability_version,
            adapter_key: broker.adapter_key ?? null,
            adapter_version: broker.adapter_version ?? null,
          } satisfies ChatCanonicalRuntimeSnapshot['capability']),
        broker: {
          id: broker.id,
          status: broker.status,
          status_message: broker.status_message ?? null,
        },
        planner: planner
          ? {
              id: planner.id,
              status: planner.status,
              status_message: planner.status_message ?? null,
              budget_profile: planner.budget_profile,
              active_nodes: nodesByPlanner.get(planner.id) ?? [],
            }
          : null,
        artifact: buildArtifact(broker, planner),
        coverage_gaps: [
          ...new Set([
            ...coverageGaps(
              broker.coverage_json,
              planner?.coverage_json,
              planner?.partial_result_json,
              planner?.final_result_json
            ),
            ...adapterLimitations(broker.result_json),
          ]),
        ],
        read_coverage: readCoverage,
        atomic_injection: atomicInjectionByAgentRun.get(agentRunId) ?? null,
        read_compaction: compactedReadsByRun.get(agentRunId) ?? null,
        needs_input: needsInputMessage
          ? {
              message: needsInputMessage,
              node_key:
                (nodesByPlanner.get(planner?.id) ?? []).find(
                  (node) => node.status === 'waiting_for_user'
                )?.key ?? null,
            }
          : null,
        /* An incomplete read makes the turn partial whatever the run's own status says: the run
           completed, the read did not, and rule #1 is about the read. */
        partial: (proposalOverlay?.partial ?? state === 'partial') || readCoverage !== null,
        cancellable:
          proposalOverlay?.cancellable ??
          [
            'active',
            'waiting_for_provider',
            'waiting_for_background',
            'needs_input',
            'cancel_requested',
          ].includes(state),
        write_proposals: proposals,
      })
    }
    for (const [agentRunId, proposals] of writeProposalsByRunId) {
      if (snapshots.has(agentRunId)) continue
      const snapshot = buildProposalOnlySnapshot(proposals)
      if (snapshot) snapshots.set(agentRunId, snapshot)
    }
    return snapshots
  }

  async loadOne(input: {
    tenantId: string
    agentSessionRunId: string
  }): Promise<ChatCanonicalRuntimeSnapshot | null> {
    const snapshots = await this.loadMany({
      tenantId: input.tenantId,
      agentSessionRunIds: [input.agentSessionRunId],
    })
    return snapshots.get(input.agentSessionRunId) ?? null
  }
}
