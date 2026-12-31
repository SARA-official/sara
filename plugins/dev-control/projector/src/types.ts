export type JsonPrimitive = null | boolean | number | string
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }
export type JsonObject = { readonly [key: string]: JsonValue }

export interface HostEventV1 {
  readonly schema_version: 1
  readonly event_id: string
  readonly event_type: string
  readonly occurred_at: string
  readonly producer: {
    readonly host_id: string
    readonly producer_id: string
    readonly sequence: number
    readonly bridge_version: string
  }
  readonly project_key: string
  readonly correlation_id: string
  readonly causation_id?: string | null
  readonly data: JsonObject
}

export interface StreamKey {
  readonly host_id: string
  readonly producer_id: string
}

export interface StreamCursors {
  /** Highest canonical sequence present, even when lower sequences are missing. */
  readonly received_high_watermark: number
  /** Highest canonical sequence received without a gap from sequence one. */
  readonly received_through: number
  /** Highest contiguous sequence whose projection committed successfully. */
  readonly projected_through: number
}

export interface AcceptedReceipt {
  readonly kind: 'accepted'
  readonly event_id: string
  readonly event_hash: string
  readonly sequence: number
}

export interface ConflictReceipt {
  readonly kind: 'conflict'
  readonly event_id: string
  readonly event_hash: string
  readonly sequence: number
  readonly conflict_id: string
  readonly axes: readonly ConflictAxis[]
}

export interface RejectedReceipt {
  readonly kind: 'rejected'
  readonly code:
    | 'HOST_EVENT_INVALID'
    | 'HOST_EVENT_SCHEMA_UNSUPPORTED'
    | 'HOST_EVENT_SEQUENCE_INVALID'
  readonly message: string
}

export type StoredReceipt = AcceptedReceipt | ConflictReceipt
export type Receipt = StoredReceipt | RejectedReceipt

export interface LedgerRecord {
  readonly sequence: number
  readonly event_id: string
  readonly event_hash: string
  readonly canonical_envelope: string
  readonly event: HostEventV1
  readonly stored_result: AcceptedReceipt
}

export type ConflictAxis = 'event_id' | 'sequence'

export interface ConflictEnvelopeEvidence {
  readonly event_hash: string
  readonly canonical_envelope: string
  readonly event: HostEventV1
}

export interface ConflictAxisEvidence {
  readonly axis: ConflictAxis
  readonly key: string
  /** Always canonical-order sorted; neither arrival order nor winner is implied. */
  readonly envelopes: readonly [ConflictEnvelopeEvidence, ConflictEnvelopeEvidence]
}

export interface ConflictRecord {
  readonly conflict_id: string
  readonly incoming_event_hash: string
  readonly evidence: readonly ConflictAxisEvidence[]
  readonly stored_result: ConflictReceipt
}

export interface ProjectedEffect {
  readonly effect_id: string
  readonly type: string
  readonly payload: JsonObject
}

export interface StatusChange {
  readonly entity_id: string
  readonly status: string
  readonly terminal: boolean
}

export interface RestartEvidence {
  readonly entity_id: string
  readonly from_status: string
  readonly to_status: string
  readonly event_id: string
  readonly event_hash: string
  readonly sequence: number
}

interface ProjectionDecisionBase {
  readonly sequence: number
  readonly event_id: string
  readonly event_hash: string
}

export interface PendingProjectionDecision extends ProjectionDecisionBase {
  readonly status: 'pending'
}

export interface QuarantinedProjectionDecision extends ProjectionDecisionBase {
  readonly status: 'quarantined'
  readonly code: 'EVENT_TYPE_UNSUPPORTED'
  readonly event_type: string
}

export interface FailedProjectionDecision extends ProjectionDecisionBase {
  readonly status: 'failed'
  readonly attempts: number
  readonly code: 'PROJECTION_FAILED'
  readonly message: string
}

export interface ProjectedProjectionDecision extends ProjectionDecisionBase {
  readonly status: 'projected'
  readonly attempts: number
  readonly restart_event: boolean
  readonly state_sha256_before: string
  readonly state_sha256_after: string
  readonly effects: readonly ProjectedEffect[]
  readonly status_changes: readonly StatusChange[]
  readonly restart_evidence: readonly RestartEvidence[]
}

export type ProjectionDecision =
  | PendingProjectionDecision
  | QuarantinedProjectionDecision
  | FailedProjectionDecision
  | ProjectedProjectionDecision

export interface LifecycleStatus {
  readonly entity_id: string
  readonly status: string
  readonly terminal: boolean
}

export interface StreamProjection {
  readonly model: JsonObject
  readonly lifecycle: readonly LifecycleStatus[]
  readonly decisions: readonly ProjectionDecision[]
}

export interface ProjectorStreamState {
  readonly stream: StreamKey
  readonly health: 'healthy' | 'degraded'
  readonly degradation_reasons: readonly string[]
  readonly cursors: StreamCursors
  /** Sorted by sequence. Canonical records are never replaced by later envelopes. */
  readonly ledger: readonly LedgerRecord[]
  /** Sorted by conflict ID. Conflicts are durable and never rewrite the ledger. */
  readonly conflicts: readonly ConflictRecord[]
  readonly projection: StreamProjection
}

export interface ProjectorState {
  readonly state_version: 1
  /** Sorted by (host_id, producer_id). */
  readonly streams: readonly ProjectorStreamState[]
}

export interface ProjectionOutcome {
  readonly model: JsonObject
  readonly effects?: readonly {
    readonly type: string
    readonly payload: JsonObject
  }[]
  readonly status_changes?: readonly StatusChange[]
}

export interface ProjectionContext {
  readonly stream: StreamKey
  readonly model: JsonObject
  readonly lifecycle: readonly LifecycleStatus[]
  readonly event: HostEventV1
  readonly event_hash: string
}

export interface ProjectionHandler {
  /**
   * A restart handler is the sole authority permitted to reopen a terminal lifecycle entity.
   * The reducer records the exact HostEvent as restart evidence.
   */
  readonly restart_event?: true
  project(context: ProjectionContext): ProjectionOutcome
}

export type ProjectionEngine = Readonly<Record<string, ProjectionHandler>>

export interface ProjectorTransition {
  readonly state: ProjectorState
  readonly result: Receipt
  /** Declarative effects newly committed by this call; duplicates always return an empty list. */
  readonly emitted_effects: readonly ProjectedEffect[]
}

export interface ProjectorRestoreTransition {
  readonly state: ProjectorState
  readonly resumed_sequences: readonly {
    readonly stream: StreamKey
    readonly sequence: number
  }[]
  /** Only effects newly committed while resuming; prior projected effects are never re-emitted. */
  readonly emitted_effects: readonly ProjectedEffect[]
}
