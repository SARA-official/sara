import { createHash } from 'node:crypto'

import type {
  AtomicUnitProjectionWriterControl,
  AtomicUnitProjectionWriterStage,
} from './AtomicUnitProjectionContracts'
import type { AtomicUnitProjectionWriterControlReader } from './AtomicUnitProjectionWriterControl'
import {
  compatibilityProjectionRecordRow,
  type AtomicUnitCurrentProjectionProvider,
} from './AtomicUnitPersistedCompatibilityWriter'

/**
 * AU6.consumer-migration, contact family, shadow only.
 *
 * `AtomicUnitChatContextDualReadService` already proves the shape this needs for the chat-context
 * tier: run both reads, diff them structurally, persist a bounded, hashed metric, never raw
 * content. This is the same shape pointed at the C13 Knowledge read path instead: the legacy
 * `ai_knowledge_record` a consumer gets today versus the record the compatibility writer would
 * persist from the current `knowledge_compatibility` projection head, both seen through the SAME
 * `presentKnowledgeRecord` mapper the two Knowledge routes use.
 *
 * The gate is the writer-control stage, which is the C13 fence itself: only `shadow` compares.
 * `legacy_primary` (12 of 13 live rows) reads the control and stops — no projection read, no
 * comparison, no metric, and the route's response is untouched either way.
 */
export const ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_SCHEMA =
  'sara.atomic-unit-knowledge-consumer-shadow-metric.v1' as const

/** The families this slice compares. Contact only: it is the one family with a live proof record. */
export const ATOMIC_UNIT_KNOWLEDGE_DUAL_READ_FAMILIES: readonly string[] = Object.freeze([
  'contact',
])

/** The stage at which the comparison runs. Legacy stays primary here — see the writer fence. */
export const ATOMIC_UNIT_KNOWLEDGE_DUAL_READ_STAGE: AtomicUnitProjectionWriterStage = 'shadow'

export const ATOMIC_UNIT_KNOWLEDGE_SCALAR_FIELDS = Object.freeze([
  'title',
  'summary_short',
  'summary_long',
  'status_text',
] as const)

export const ATOMIC_UNIT_KNOWLEDGE_LIST_FIELDS = Object.freeze([
  'facts',
  'decisions',
  'action_items',
  'risks',
  'opportunities',
] as const)

export type AtomicUnitKnowledgeComparedField =
  | (typeof ATOMIC_UNIT_KNOWLEDGE_SCALAR_FIELDS)[number]
  | (typeof ATOMIC_UNIT_KNOWLEDGE_LIST_FIELDS)[number]

export type AtomicUnitKnowledgeDiffClass =
  | 'match'
  | 'legacy_only'
  | 'atomic_only'
  | 'value_conflict'

export interface AtomicUnitKnowledgeFieldDiff {
  field: AtomicUnitKnowledgeComparedField
  diff_class: AtomicUnitKnowledgeDiffClass
  legacy_present: boolean
  atomic_present: boolean
  legacy_item_count: number
  atomic_item_count: number
  matched_item_count: number
  legacy_only_item_count: number
  atomic_only_item_count: number
  legacy_value_hash: string | null
  atomic_value_hash: string | null
}

export type AtomicUnitKnowledgeAtomicStatus = 'present' | 'absent' | 'failed'

export interface AtomicUnitKnowledgeShadowMetric {
  schema: typeof ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_SCHEMA
  consumer: string
  tenant_id_hash: string
  object_family: string
  legacy_record_type: string | null
  atomic_record_type: string | null
  primary_entity_id_hash: string
  legacy_record_id_hash: string | null
  atomic_projection_id_hash: string | null
  writer_control_stage: string
  writer_control_version: number
  atomic_status: AtomicUnitKnowledgeAtomicStatus
  atomic_reason_code: string | null
  field_count: number
  match_count: number
  legacy_only_count: number
  atomic_only_count: number
  value_conflict_count: number
  fields: readonly AtomicUnitKnowledgeFieldDiff[]
}

export interface AtomicUnitKnowledgeShadowMetricStore {
  persist(metric: Readonly<AtomicUnitKnowledgeShadowMetric>): Promise<void>
}

export interface AtomicUnitTelemetryLogger {
  info(fields: Readonly<Record<string, unknown>>, message: string): void
}

/**
 * The sink. `object_projection` has no column that means "a read-time comparison against the
 * legacy record" — every jsonb column it has (`coverage_json`, `omissions_json`,
 * `contradictions_json`) is the projection's own generation-time content, parsed by a strict
 * schema — and a new narrow table is a forward migration, which this repository cannot take right
 * now (the single pending slot is held). So the metric goes where the chat-context dual read's
 * metric already goes: one structured log line with a stable event name, greppable as
 * `atomic_unit_knowledge_shadow_diff`. The metric object is the same either way, so moving to a
 * table later is a change of this class and nothing else.
 */
export const ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_EVENT =
  'atomic_unit_knowledge_shadow_diff' as const

export class AtomicUnitKnowledgeShadowMetricLogger implements AtomicUnitKnowledgeShadowMetricStore {
  constructor(private readonly logger: AtomicUnitTelemetryLogger) {}

  async persist(metric: Readonly<AtomicUnitKnowledgeShadowMetric>): Promise<void> {
    this.logger.info(
      { event: ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_EVENT, ...metric },
      'Atomic Unit knowledge shadow diff'
    )
  }
}

export type AtomicUnitKnowledgeSkipReason =
  | 'OBJECT_FAMILY_OUT_OF_SCOPE'
  | 'WRITER_CONTROL_UNAVAILABLE'
  | 'STAGE_NOT_SHADOW'

export interface AtomicUnitKnowledgeDualReadOutcome {
  shadow_executed: boolean
  stage: string | null
  skipped_reason: AtomicUnitKnowledgeSkipReason | null
  metric: Readonly<AtomicUnitKnowledgeShadowMetric> | null
  metric_error: string | null
}

export interface AtomicUnitKnowledgeDualReadRequest {
  /** Which of the two Knowledge routes observed this record. */
  consumer: string
  tenant_id: string
  object_family: string
  primary_entity_id: string
  /** The record the route is about to return, already through `presentKnowledgeRecord`. */
  legacy_record: Readonly<Record<string, unknown>>
}

/** The route's own mapper, injected so this service never imports a route module. */
export type AtomicUnitKnowledgeRecordPresenter = (
  record: Record<string, unknown>
) => Record<string, unknown>

export interface AtomicUnitKnowledgeShadowObserver {
  observe(
    request: Readonly<AtomicUnitKnowledgeDualReadRequest>
  ): Promise<AtomicUnitKnowledgeDualReadOutcome>
}

/**
 * How long a writer-control stage may be reused on the read path.
 *
 * The entity route observes once per returned record, so an uncached lookup costs a round trip per
 * record on a hot route for a comparison that is off at every stage but `shadow`. Five seconds
 * collapses that to one lookup per family per tenant per window.
 *
 * The number is bounded by a live procedure, not by taste: the orchestrator flips this row by hand
 * during a proof excursion and expects the next request to see the new stage. Tonight's excursion
 * held each stage for minutes (19:50:32Z to 20:01:27Z across four flips), so five seconds is far
 * below the smallest human step in it while still removing the per-record cost. It is deliberately
 * single-digit: anything longer starts to look like a stage that did not take.
 */
export const ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS = 5_000

/** Bounded so a tenant/family fan-out cannot grow this map without limit. */
const WRITER_CONTROL_MEMO_MAX_ENTRIES = 64

/**
 * A short-lived memo over the writer control, for the read path only.
 *
 * This never sits under `PersistentAtomicUnitKnowledgeWriterFence`: the fence decides whether a
 * write is permitted and must always read the live stage. This memo only decides whether an
 * observation runs, so a few seconds of staleness costs at worst one skipped or one extra
 * comparison — never a write that should have been refused.
 */
export class MemoizedAtomicUnitProjectionWriterControlReader implements AtomicUnitProjectionWriterControlReader {
  private readonly entries = new Map<
    string,
    { expiresAt: number; control: AtomicUnitProjectionWriterControl | null }
  >()

  constructor(
    private readonly inner: AtomicUnitProjectionWriterControlReader,
    private readonly ttlMs: number = ATOMIC_UNIT_KNOWLEDGE_WRITER_CONTROL_TTL_MS,
    private readonly now: () => number = () => Date.now()
  ) {}

  async getControl(
    tenantId: string,
    objectFamily: string
  ): Promise<AtomicUnitProjectionWriterControl | null> {
    // A NUL separator, so no tenant id and family pair can collide with another.
    const key = `${tenantId}\u0000${objectFamily}`
    const at = this.now()
    const cached = this.entries.get(key)
    if (cached && cached.expiresAt > at) return cached.control
    // A throw is never cached: an unreadable control must be retried, not remembered.
    const control = await this.inner.getControl(tenantId, objectFamily)
    this.entries.delete(key)
    this.entries.set(key, { expiresAt: at + this.ttlMs, control })
    while (this.entries.size > WRITER_CONTROL_MEMO_MAX_ENTRIES) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
    return control
  }
}

function hash(domain: string, value: unknown): string {
  return createHash('sha256')
    .update(domain)
    .update('\0')
    .update(JSON.stringify(value ?? null))
    .digest('hex')
}

function optionalHash(domain: string, value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? hash(domain, value.trim()) : null
}

function scalarText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function scalarItems(value: unknown): readonly string[] {
  const text = scalarText(value)
  return text === null ? [] : [text]
}

function listItems(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const items: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text) items.push(text)
      continue
    }
    if (item === null || item === undefined) continue
    try {
      items.push(JSON.stringify(item))
    } catch {
      items.push('[unserializable]')
    }
  }
  return items
}

function multisetOverlap(
  legacy: readonly string[],
  atomic: readonly string[]
): { matched: number; legacyOnly: number; atomicOnly: number } {
  const remaining = new Map<string, number>()
  for (const item of atomic) remaining.set(item, (remaining.get(item) ?? 0) + 1)
  let matched = 0
  for (const item of legacy) {
    const count = remaining.get(item) ?? 0
    if (count > 0) {
      matched += 1
      remaining.set(item, count - 1)
    }
  }
  return { matched, legacyOnly: legacy.length - matched, atomicOnly: atomic.length - matched }
}

/**
 * One field, both sides normalised to an ordered list of texts — a scalar is a list of at most
 * one. `match` needs the same texts in the same order, because order is what a panel renders; a
 * reordering is a `value_conflict` whose item counts show that nothing was actually lost.
 */
function fieldDiff(
  field: AtomicUnitKnowledgeComparedField,
  legacy: readonly string[],
  atomic: readonly string[]
): AtomicUnitKnowledgeFieldDiff {
  const overlap = multisetOverlap(legacy, atomic)
  const ordered = legacy.length === atomic.length && legacy.every((item, i) => item === atomic[i])
  const diffClass: AtomicUnitKnowledgeDiffClass =
    !legacy.length && !atomic.length
      ? 'match'
      : !atomic.length
        ? 'legacy_only'
        : !legacy.length
          ? 'atomic_only'
          : ordered
            ? 'match'
            : 'value_conflict'
  return {
    field,
    diff_class: diffClass,
    legacy_present: legacy.length > 0,
    atomic_present: atomic.length > 0,
    legacy_item_count: legacy.length,
    atomic_item_count: atomic.length,
    matched_item_count: overlap.matched,
    legacy_only_item_count: overlap.legacyOnly,
    atomic_only_item_count: overlap.atomicOnly,
    legacy_value_hash: legacy.length ? hash('knowledge-field', legacy) : null,
    atomic_value_hash: atomic.length ? hash('knowledge-field', atomic) : null,
  }
}

/**
 * The comparator. Both sides are `presentKnowledgeRecord` output; `atomic` is `null` when there is
 * no comparable compatibility projection, which reads as `legacy_only` on every populated field
 * rather than as silence.
 */
export function compareAtomicUnitKnowledgeRecords(
  input: Readonly<{
    consumer: string
    tenant_id: string
    object_family: string
    primary_entity_id: string
    legacy: Readonly<Record<string, unknown>>
    atomic: Readonly<Record<string, unknown>> | null
    atomic_projection_id: string | null
    atomic_status: AtomicUnitKnowledgeAtomicStatus
    atomic_reason_code: string | null
    writer_control_stage: string
    writer_control_version: number
  }>
): AtomicUnitKnowledgeShadowMetric {
  const atomic = input.atomic ?? {}
  const fields: AtomicUnitKnowledgeFieldDiff[] =
    input.atomic_status === 'failed'
      ? []
      : [
          ...ATOMIC_UNIT_KNOWLEDGE_SCALAR_FIELDS.map((field) =>
            fieldDiff(field, scalarItems(input.legacy[field]), scalarItems(atomic[field]))
          ),
          ...ATOMIC_UNIT_KNOWLEDGE_LIST_FIELDS.map((field) =>
            fieldDiff(field, listItems(input.legacy[field]), listItems(atomic[field]))
          ),
        ]
  const count = (diffClass: AtomicUnitKnowledgeDiffClass) =>
    fields.reduce((total, diff) => total + (diff.diff_class === diffClass ? 1 : 0), 0)
  return Object.freeze({
    schema: ATOMIC_UNIT_KNOWLEDGE_SHADOW_METRIC_SCHEMA,
    consumer: input.consumer,
    tenant_id_hash: hash('knowledge-tenant', input.tenant_id),
    object_family: input.object_family,
    legacy_record_type: scalarText(input.legacy.record_type),
    atomic_record_type: scalarText(atomic.record_type),
    primary_entity_id_hash: hash('knowledge-primary-entity', input.primary_entity_id),
    legacy_record_id_hash: optionalHash('knowledge-record-id', input.legacy.id),
    atomic_projection_id_hash: optionalHash('knowledge-projection-id', input.atomic_projection_id),
    writer_control_stage: input.writer_control_stage,
    writer_control_version: input.writer_control_version,
    atomic_status: input.atomic_status,
    atomic_reason_code: input.atomic_reason_code,
    field_count: fields.length,
    match_count: count('match'),
    legacy_only_count: count('legacy_only'),
    atomic_only_count: count('atomic_only'),
    value_conflict_count: count('value_conflict'),
    fields: Object.freeze(fields),
  })
}

export class AtomicUnitKnowledgeConsumerDualReadService implements AtomicUnitKnowledgeShadowObserver {
  constructor(
    private readonly controls: AtomicUnitProjectionWriterControlReader,
    private readonly projections: AtomicUnitCurrentProjectionProvider,
    private readonly metrics: AtomicUnitKnowledgeShadowMetricStore,
    private readonly present: AtomicUnitKnowledgeRecordPresenter
  ) {}

  async observe(
    request: Readonly<AtomicUnitKnowledgeDualReadRequest>
  ): Promise<AtomicUnitKnowledgeDualReadOutcome> {
    const skipped = (stage: string | null, reason: AtomicUnitKnowledgeSkipReason) => ({
      shadow_executed: false,
      stage,
      skipped_reason: reason,
      metric: null,
      metric_error: null,
    })
    if (!ATOMIC_UNIT_KNOWLEDGE_DUAL_READ_FAMILIES.includes(request.object_family)) {
      return skipped(null, 'OBJECT_FAMILY_OUT_OF_SCOPE')
    }

    let control
    try {
      control = await this.controls.getControl(request.tenant_id, request.object_family)
    } catch {
      return skipped(null, 'WRITER_CONTROL_UNAVAILABLE')
    }
    if (!control) return skipped(null, 'WRITER_CONTROL_UNAVAILABLE')
    if (control.stage !== ATOMIC_UNIT_KNOWLEDGE_DUAL_READ_STAGE) {
      return skipped(control.stage, 'STAGE_NOT_SHADOW')
    }

    let atomic: Readonly<Record<string, unknown>> | null = null
    let projectionId: string | null = null
    let status: AtomicUnitKnowledgeAtomicStatus = 'absent'
    let reason: string | null = 'NO_CURRENT_COMPATIBILITY_PROJECTION'
    try {
      const current = await this.projections.loadCurrent({
        tenantId: request.tenant_id,
        objectFamily: request.object_family,
        recordType: scalarText(request.legacy_record.record_type) ?? request.object_family,
        primaryEntityId: request.primary_entity_id,
        capabilityId: control.capabilityId,
        capabilityVersion: control.capabilityVersion,
        expectedDecisionId: control.decisionId,
        expectedDecisionRevision: control.decisionRevision,
      })
      if (current) {
        projectionId = current.projection.projection_id
        const legacyRecordType = scalarText(request.legacy_record.record_type)
        if (current.projection.projection_state !== 'shadow_ready') {
          reason = 'COMPATIBILITY_PROJECTION_NOT_SHADOW_READY'
        } else if (legacyRecordType && current.projection.record_type !== legacyRecordType) {
          reason = 'COMPATIBILITY_RECORD_TYPE_MISMATCH'
        } else {
          atomic = this.present(compatibilityProjectionRecordRow(current.projection))
          status = 'present'
          reason = null
        }
      }
    } catch (error) {
      status = 'failed'
      reason =
        error instanceof Error
          ? (error.name || 'ATOMIC_COMPATIBILITY_READ_FAILED').slice(0, 200)
          : 'ATOMIC_COMPATIBILITY_READ_FAILED'
    }

    const metric = compareAtomicUnitKnowledgeRecords({
      consumer: request.consumer,
      tenant_id: request.tenant_id,
      object_family: request.object_family,
      primary_entity_id: request.primary_entity_id,
      legacy: request.legacy_record,
      atomic,
      atomic_projection_id: projectionId,
      atomic_status: status,
      atomic_reason_code: reason,
      writer_control_stage: control.stage,
      writer_control_version: control.controlVersion,
    })
    let metricError: string | null = null
    try {
      await this.metrics.persist(metric)
    } catch (error) {
      metricError =
        error instanceof Error
          ? error.message.slice(0, 200)
          : 'ATOMIC_KNOWLEDGE_SHADOW_METRIC_PERSIST_FAILED'
    }
    return {
      shadow_executed: true,
      stage: control.stage,
      skipped_reason: null,
      metric,
      metric_error: metricError,
    }
  }
}
