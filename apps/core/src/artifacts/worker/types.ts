/**
 * PPW-402 render worker — shared vocabulary for the artifact_render_operation pipeline.
 *
 * The DDL (V20260928180320) keeps two state machines on one row and they must never be
 * confused (header :83-88): `state` (queued|running|succeeded|failed|cancelled) is the
 * business claim driven by the fence CAS, while `outbox_state`
 * (pending|delivering|delivered|delivery_blocked) plus the lease trio
 * (lease_owner/lease_generation/lease_until) belong to the completion notice only.
 * Vocabulary and error style mirror ai-employees/canonical/subprocess/outbox.ts 1:1.
 */

/** `artifact_render_operation.state` closed CHECK vocabulary (V20260928180320:137-138). */
export type ArtifactRenderOperationState =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

/** `artifact_render_operation.outbox_state` CHECK vocabulary (V20260928180320:152-153). */
export type ArtifactRenderOutboxState =
  | 'pending'
  | 'delivering'
  | 'delivered'
  | 'delivery_blocked'

/** The business fence pair a state-transitioning write must present (CAS, DDL :74-76). */
export interface ArtifactRenderFence {
  fence: number
}

/** The outbox delivery lease (lease trio belongs to the outbox only, DDL :83-88). */
export interface ArtifactRenderDeliveryLease {
  owner: string
  generation: number
  expiresAt: Date
}

/**
 * Structured render error persisted into `last_error` / output `evidence_json`. The DDL admits
 * only a jsonb object with string `code` + `message` (V20260928180320:163-168); `attempt`
 * records which attempt produced it (contract 2: failed ⇒ evidence {code,message,attempt}).
 */
export interface ArtifactRenderError {
  code: string
  message: string
  attempt?: number
  /**
   * `false`: the same source fails the same way on every attempt (content that does not fit a
   * slide), so the operation ends at once instead of using its remaining attempts.
   */
  retryable?: boolean
  /** The renderer's own diagnosis, e.g. `overflowing_slide_numbers`. */
  details?: Record<string, unknown>
}

/** A deck or document whose content does not fit its fixed layout; never retried. */
export const ARTIFACT_RENDER_CONTENT_OVERFLOW = 'CONTENT_OVERFLOW'

/**
 * Worker-side error codes. These are deliberately NOT the `ArtifactErrorCode` set of S1
 * (those are request-side codes the create path can raise); the worker owns the render-side
 * vocabulary, mirroring how the subprocess framework owns SUBPROCESS_* codes.
 */
export const ARTIFACT_RENDER_STATE_CONFLICT = 'RENDER_STATE_CONFLICT'
export const ARTIFACT_RENDER_CONTRACT_INVALID = 'RENDER_CONTRACT_INVALID'
export const ARTIFACT_RENDER_MISSING = 'RENDERER_MISSING'
export const ARTIFACT_RENDER_SOURCE_INVALID = 'SOURCE_INVALID'
export const ARTIFACT_RENDER_PAYLOAD_LIMIT = 'PAYLOAD_LIMIT'
export const ARTIFACT_RENDER_OUTPUT_INVALID = 'OUTPUT_INVALID'
export const ARTIFACT_RENDER_ATTEMPTS_EXHAUSTED = 'RENDER_ATTEMPTS_EXHAUSTED'

/** Thrown on every failed fence/lease guard — the SUBPROCESS_STATE_CONFLICT analogue. */
export class ArtifactRenderFenceError extends Error {
  constructor(message = 'stale render lease fence') {
    super(`${ARTIFACT_RENDER_STATE_CONFLICT}: ${message}`)
    this.name = 'ArtifactRenderFenceError' }
}

/** Refused state transition or malformed input at the pipeline boundary. */
export class ArtifactRenderContractError extends Error {
  constructor(message: string) {
    super(`${ARTIFACT_RENDER_CONTRACT_INVALID}: ${message}`)
    this.name = 'ArtifactRenderContractError'
  }
}

/**
 * BullMQ payload the artifact.render lane dispatches after a successful fence claim. It carries
 * exactly what the executor needs to re-assert the claim (operation id + post-claim fence) plus
 * the owner identity for the worker tenant context (runWorkerJobWithTenantContext reads
 * tenant_id/user_id, workers/index.ts:186-209).
 */
export interface ArtifactRenderJobData {
  tenant_id: string
  lane: 'artifact.render'
  item_id: string
  item_type: 'artifact_render_operation'
  worker_id: string
  user_id: string | null
  claimed_at: string
  /** ISO watchdog deadline mirrored from the claim (LaneExecutorJobData shape parity). */
  lease_until: string
  operation_fence: number
  artifact_id: string
  revision_id: string
}

/** Executor result shape shared with the lane workers, mirroring LaneExecutorResult usage. */
export interface ArtifactRenderExecutorResult {
  success: boolean
  item_id: string
  status: 'succeeded' | 'rescheduled' | 'failed' | 'skipped'
  duration_ms: number
  error?: string
}
