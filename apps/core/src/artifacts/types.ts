/**
 * PPW-102 artifact identity contract types (slice S1).
 *
 * Column truth is the Train-13 DDL:
 * V20260928180000__artifact_identity_instance_and_revision_v1.sql,
 * V20260928180140__artifact_output_binding_and_relation_v1.sql,
 * V20260928180320__artifact_render_operation_v1.sql. Where the slice contract and the executed
 * train disagree the DDL wins: only `artifact_instance` carries a `public_id`; the revision,
 * output and operation references in a receipt are the row uuids (Main's binding clarification,
 * 2026-09-28: revision_ref is the revision uuid — persistent and uncountable; `rev_` survives
 * only as a public-id utility prefix until some future train gives revisions a column).
 *
 * The cross-slice seam (resolve/seal/read shapes S4-S9 consume) is ./ports. The row types below
 * are the module-internal persistence mirror, declared here because the `artifact_*` tables are
 * not (yet) part of the central `Database` interface in ../config/database and this slice may
 * not edit it — exactly as CalendarSharingService.ts:91, ReminderService.ts:16/91 and
 * ContactService.ts:185 each own a module-local Kysely schema.
 */

import type { ColumnType, Kysely, Selectable, Transaction } from 'kysely'
import type {
  AgentSessionRunTable,
  AgentSessionStepTable,
  TaskResultTable,
} from '../config/database'
import type { ArtifactCtx } from './ports'

export type { ArtifactCtx }

export type ArtifactType = 'chart' | 'diagram' | 'document' | 'presentation' | 'page'

export type OutputFormat = 'svg' | 'png' | 'pdf' | 'docx' | 'pptx' | 'xlsx'

/** Receipt-level state vocabulary (ppw-103 §4). A service projection, never a DB value (K1/K5). */
export type ReceiptState = 'ready' | 'queued' | 'rendering' | 'partial' | 'failed' | 'cancelled'

/** Receipt-level per-output state (KORRIGTUR K1: the DB only ever stores pending|ready|failed|retired). */
export type ArtifactOutputReceiptState =
  | 'queued'
  | 'rendering'
  | 'validating'
  | 'ready'
  | 'failed'
  | 'cancelled'

/** `artifact_output.state` closed CHECK vocabulary (V20260928180140:126-127). */
export type ArtifactOutputDbState = 'pending' | 'ready' | 'failed' | 'retired'

/** `artifact_render_operation.state` CHECK vocabulary (V20260928180320:137-138). */
export type ArtifactOperationDbState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** `artifact_relation.from_kind`/`to_kind` CHECK vocabulary (V20260928180140:167-170). */
export type ArtifactRelationEndKind = 'artifact_revision' | 'message_part' | 'task_result'

export interface ArtifactReceiptOutput {
  format: OutputFormat
  state: ArtifactOutputReceiptState
  output_ref: string | null
  /**
   * The slot's stored role (`primary`, or a rendered deck's page image `slide-page-<NNN>`).
   * Additive and optional: a viewer addresses ONE page image by its role instead of guessing a
   * page order from slot position, and a details list can tell a deck file from a page raster.
   * Absent when the projecting caller did not read the column — never a guessed value.
   */
  role?: string
  /** Sealed byte size as stored; null while the slot is unsealed. Additive, for a details list. */
  size_bytes?: number | null
}

/** Server-owned operational metadata frozen at the artifact authoring boundary. */
export interface ArtifactReadCoverageBoundary {
  tenant_id: string
  actor_user_id: string
  session_id: string
  turn_id: string
  run_id: string
  read_step_ids: string[]
}

export interface ArtifactReadCoverageGap {
  step_id: string
  tool: string
  source_scope: Record<string, unknown>
  reason_code: string
  reason: string
}

export type ArtifactReadCoverage = {
  schema: 'sara.artifact-read-coverage.v1'
  gaps: ArtifactReadCoverageGap[]
} & (
  | { status: 'known'; boundary: ArtifactReadCoverageBoundary }
  | { status: 'unknown'; boundary: ArtifactReadCoverageBoundary | null; unknown_reason: string }
)

export interface ArtifactReceipt {
  artifact_ref: string
  revision_ref: string
  operation_ref: string | null
  state: ReceiptState
  outputs: ArtifactReceiptOutput[]
  warnings: Array<{ code: string; message: string }>
  /** Stored revision snapshot; legacy revisions explicitly project unknown. */
  coverage?: ArtifactReadCoverage
}

export type ArtifactErrorCode =
  | 'OWNER_CONTEXT_REQUIRED'
  | 'SOURCE_INVALID'
  | 'TYPE_DISABLED'
  | 'OUTPUT_UNSUPPORTED'
  | 'REFERENCE_NOT_ACCESSIBLE'
  | 'SOURCE_VERSION_CONFLICT'
  | 'PAYLOAD_LIMIT'
  | 'IDEMPOTENCY_CONFLICT'

/**
 * The spec's error set (§5) collapses to the eight the Core creation/read path can raise itself;
 * the render-worker codes (RENDER_FAILED, OUTPUT_VALIDATION_FAILED, …) belong to the seal side.
 * `details` carries the limits-diagnosis ppw-103 §5 demands: which bound an input exceeded —
 * never metadata of inaccessible resources.
 */
export class ArtifactError extends Error {
  readonly code: ArtifactErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: ArtifactErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ArtifactError'
    this.code = code
    this.details = details
  }
}

/**
 * Durable dedupe/message binding S1 writes in the same TX as the identity rows
 * (ppw-102 identity §3/§4; DDL `artifact_relation_message_part_tool_call_check` makes the
 * message_part end and the causative tool-call id mutually required).
 */
export interface ArtifactDeliveryBinding {
  message_part_id: string
  causative_tool_call_id: string
}

/** Source-carrying request fields the one normalization pass validates for create and append. */
export interface ArtifactSourceRequestFields {
  /** Internal server context only; never a model/tool input or part of authored-source identity. */
  read_coverage?: ArtifactReadCoverage
  source: unknown
  /** One of the DDL source_kind CHECK vocabulary values; anything else fails SOURCE_INVALID. */
  source_kind: string
  source_schema_version: number
  outputs?: OutputFormat[]
  /**
   * Canonical tool-call identity from the trusted runtime. Output-bearing first revisions persist
   * and replay their render operation with this key; append exports use the same key when the exact
   * revision export request is enqueued.
   */
  idempotency_key?: string
  /** sha256(JCS{type,title,source,outputs}); verified against re-derived stored facts on replay. */
  request_fingerprint?: string
  delivery_binding?: ArtifactDeliveryBinding
  profile_pin?: string
  template_pin?: string
  locale?: string
}

export interface CreateArtifactInput extends ArtifactSourceRequestFields {
  type: ArtifactType
  title: string
  summary?: string
}

/** Trailing options of appendRevision; the pinned primary arguments travel positionally. */
export interface AppendRevisionOptions {
  /** Internal artifact edit path: atomically enqueue its exact-revision render. */
  enqueue_render?: boolean
  outputs?: OutputFormat[]
  /** If-Match-style expectation against `current_revision_id` (identity §2). */
  expected_revision_ref?: string
  idempotency_key?: string
  request_fingerprint?: string
  delivery_binding?: ArtifactDeliveryBinding
  profile_pin?: string
  template_pin?: string
  locale?: string
}

/** Server-owned render claim authority; never accepted from an artifact API/tool payload. */
export interface ArtifactRenderSettlementAuthority {
  operation_id: string
  expected_fence: number
}

/** Seal side of the ready branch (K2): all four byte bindings travel together, atomically. */
export interface ArtifactSealOutputInput {
  revision_ref: string
  format: OutputFormat
  role: string
  asset_version_id: string
  byte_sha256: string
  mime: string
  size_bytes: number
  /** Renderer evidence of the sealed file (e.g. `template: "<key>@<version>"`); stored as given. */
  evidence?: Record<string, unknown>
}

/** Seal side of the failed branch (K5): NULL in every byte column, diagnosis only in evidence_json. */
export interface ArtifactFailOutputInput {
  revision_ref: string
  format: OutputFormat
  role: string
  evidence: Record<string, unknown>
}

interface ArtifactInstanceTableRow {
  id: string
  tenant_id: string
  public_id: string
  owner_user_id: string
  artifact_type: ArtifactType
  title: string
  summary: string | null
  current_revision_id: string | null
  created_by_agent_id: string | null
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
}

interface ArtifactRevisionTableRow {
  id: string
  tenant_id: string
  artifact_id: string
  /** bigint: node-pg has no int8 parser in this process, so a selected value arrives as string. */
  revision_number: ColumnType<string, string | number, string | number>
  source_schema_version: number
  source_kind: string
  source_manifest: Record<string, unknown>
  source_sha256: string
  profile_pin: string | null
  template_pin: string | null
  locale: string | null
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
}

interface ArtifactOutputTableRow {
  id: string
  tenant_id: string
  revision_id: string
  format: OutputFormat
  role: string
  state: ArtifactOutputDbState
  asset_version_id: string | null
  byte_sha256: string | null
  mime: string | null
  /** bigint; see the revision_number note. */
  size_bytes: ColumnType<string | null, string | number | null, string | number | null>
  evidence_json: Record<string, unknown>
  created_at: Date
  updated_at: Date
}

interface ArtifactRelationTableRow {
  id: string
  tenant_id: string
  from_kind: ArtifactRelationEndKind
  from_id: string
  to_kind: ArtifactRelationEndKind
  to_id: string
  causative_tool_call_id: string | null
  relation_type: string
  created_at: Date
}

interface ArtifactRenderOperationTableRow {
  id: string
  tenant_id: string
  artifact_id: string
  revision_id: string
  requested_formats_json: OutputFormat[]
  state: ArtifactOperationDbState
  /** bigint CAS fence; a selected value arrives as a decimal string (V20260928180320:75). */
  fence: ColumnType<string, string | number, string | number>
  attempt: number
  max_attempts: number
  next_attempt_at: Date
  lease_owner: string | null
  lease_generation: number
  lease_until: Date | null
  outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  blocked_reason: string | null
  last_error: Record<string, unknown> | null
  idempotency_key: string
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
  started_at: Date | null
  completed_at: Date | null
  delivered_at: Date | null
  updated_at: Date
}

/** The task_result columns the artifact_ref resolver reads (Pick stays honest to the source). */
export type ArtifactTaskResultRow = Pick<
  TaskResultTable,
  'id' | 'tenant_id' | 'result_type' | 'title' | 'content' | 'content_json' | 'status'
>

/** Module-local schema: artifact storage plus the existing runtime rows used to fence retries. */
export interface ArtifactDatabase {
  artifact_instance: ArtifactInstanceTableRow
  artifact_revision: ArtifactRevisionTableRow
  artifact_output: ArtifactOutputTableRow
  artifact_relation: ArtifactRelationTableRow
  artifact_render_operation: ArtifactRenderOperationTableRow
  agent_session_run: AgentSessionRunTable
  agent_session_step: AgentSessionStepTable
}

/** Selected-row shapes (ColumnType unwrapped) — the types rows arrive in at the service edge. */
export type ArtifactInstanceRow = Selectable<ArtifactDatabase['artifact_instance']>
export type ArtifactRevisionRow = Selectable<ArtifactDatabase['artifact_revision']>
export type ArtifactOutputRow = Selectable<ArtifactDatabase['artifact_output']>
export type ArtifactRelationRow = Selectable<ArtifactDatabase['artifact_relation']>
export type ArtifactRenderOperationRow = Selectable<ArtifactDatabase['artifact_render_operation']>

export type ArtifactExecutor = Kysely<ArtifactDatabase> | Transaction<ArtifactDatabase>
