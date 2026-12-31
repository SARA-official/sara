/**
 * PPW-301 Task-Result-Bridge — the shared read side of `result_type: 'artifact_ref'`.
 *
 * A task result carrying the bridge type references one exact artifact revision; it copies no
 * bytes and grants no rights (relations carry NO GRANT SEMANTICS; spec/02). Every reader
 * re-checks owner authority at read time through S1's resolver — this module never caches a
 * resolved view, and it never reads the database itself, so no surface (agent loop, prompt
 * builder, REST presenter, CoreEngine executor) can drift in what the same reference means
 * (ppw-301-302-bridge-contract.md §1: schema validation and read presenter must agree).
 *
 * `revision_ref` is the revision's uuid primary key — the identity-contract correction of
 * 2026-09-28: no rev_-prefixed format exists on disk; only artifact refs carry `art_` + 22.
 *
 * Leaf module by design: it imports only the artifacts seam (`../artifacts/ports`,
 * `../artifacts/types`, `../artifacts/resolver`), never a service or canonical slice, so any
 * consumer can depend on it without closing an import cycle.
 */

import {
  ArtifactError,
  type ArtifactTaskResultRow,
  type ArtifactType,
  type OutputFormat,
} from '../artifacts/types'
import type {
  ArtifactCtx,
  ArtifactInstanceView,
  ArtifactReadPort,
  DbOutputState,
} from '../artifacts/ports'
import { resolveArtifactResultReference } from '../artifacts/resolver'

/** The closed `content_json` schema name of the bridge payload (§1 of the 301/302 contract). */
export const TASK_ARTIFACT_REF_SCHEMA = 'task-artifact-ref.v1'

export interface TaskArtifactRefPayload {
  readonly artifact_ref: string
  readonly revision_ref: string
  /** Formats the creator marked required for finalization; empty array when none are required. */
  readonly required_outputs: readonly string[]
}

const taskArtifactOutputFormats: readonly OutputFormat[] = ['svg', 'png', 'pdf', 'docx', 'pptx']

export interface TaskArtifactRefOutputView {
  readonly format: string
  readonly role: string
  /** DB vocabulary (`artifact_output_state_check`), never a receipt projection (K1). */
  readonly state: DbOutputState
}

export type TaskArtifactRefPresentation =
  | {
      readonly availability: 'available'
      readonly artifact_ref: string
      readonly revision_ref: string
      readonly title: string
      readonly artifact_type: ArtifactType
      readonly revision_number: string
      readonly outputs: readonly TaskArtifactRefOutputView[]
    }
  | {
      readonly availability: 'unavailable'
      readonly artifact_ref: string
      readonly revision_ref: string
    }
  | {
      readonly availability: 'invalid_payload'
      readonly artifact_ref: null
      readonly revision_ref: null
    }

/** The persisted bridge payload, or null when the row does not carry a complete reference. */
export function parseTaskArtifactRefPayload(contentJson: unknown): TaskArtifactRefPayload | null {
  if (!contentJson || typeof contentJson !== 'object' || Array.isArray(contentJson)) {
    return null
  }
  const raw = contentJson as Record<string, unknown>
  if (raw.schema !== TASK_ARTIFACT_REF_SCHEMA) return null
  const artifactRef = typeof raw.artifact_ref === 'string' ? raw.artifact_ref.trim() : ''
  const revisionRef = typeof raw.revision_ref === 'string' ? raw.revision_ref.trim() : ''
  if (!artifactRef || !revisionRef) return null
  const requiredOutputs = Array.isArray(raw.required_outputs)
    ? raw.required_outputs
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase())
    : []
  return {
    artifact_ref: artifactRef,
    revision_ref: revisionRef,
    required_outputs: requiredOutputs,
  }
}

/**
 * Completion-only validation for the declared required-output list. The presentation/read
 * projection keeps its historical normalization behavior in `parseTaskArtifactRefPayload`, but
 * a mutation must not turn malformed declarations into an empty (therefore ready) requirement.
 */
export function parseTaskArtifactRefCompletionPayload(
  contentJson: unknown
): TaskArtifactRefPayload | null {
  const parsed = parseTaskArtifactRefPayload(contentJson)
  if (!parsed || !contentJson || typeof contentJson !== 'object' || Array.isArray(contentJson)) {
    return null
  }

  const rawRequiredOutputs = (contentJson as Record<string, unknown>).required_outputs
  if (rawRequiredOutputs === undefined) return parsed
  if (!Array.isArray(rawRequiredOutputs)) return null

  const validOutputs = rawRequiredOutputs.every((item) => {
    if (typeof item !== 'string' || item.trim().length === 0) return false
    return taskArtifactOutputFormats.includes(item.trim().toLowerCase() as OutputFormat)
  })
  return validOutputs ? parsed : null
}

/**
 * The effective output policy shared by result validation and mutation guards. Only outputs
 * explicitly declared by the reference are required, with the historical PDF/PPTX default for
 * presentations; supported formats are not implicitly made mandatory.
 */
export function requiredTaskArtifactOutputFormats(
  requiredOutputs: readonly string[],
  artifactType: ArtifactType | null
): string[] {
  const formats = new Set(requiredOutputs)
  if (artifactType === 'presentation' && requiredOutputs.length === 0) {
    formats.add('pdf')
    formats.add('pptx')
  }
  return [...formats]
}

/**
 * Pure projection of a resolved artifact view into the bridge presentation. A view that is
 * absent — or whose current revision is not the revision the result pins — reads as
 * `unavailable`: readiness and identity of the pinned revision must be provable, never
 * assumed, and the marker carries no reason that could leak a foreign artifact's existence
 * (neutral-unavailable pattern; 301/302 contract §2).
 */
export function projectTaskArtifactRefPresentation(
  payload: TaskArtifactRefPayload,
  view: ArtifactInstanceView | null
): TaskArtifactRefPresentation {
  if (view === null || view.current_revision.id !== payload.revision_ref) {
    return {
      availability: 'unavailable',
      artifact_ref: payload.artifact_ref,
      revision_ref: payload.revision_ref,
    }
  }
  return {
    availability: 'available',
    artifact_ref: payload.artifact_ref,
    revision_ref: view.current_revision.id,
    title: view.title,
    artifact_type: view.artifact_type,
    revision_number: view.current_revision.revision_number,
    outputs: view.current_revision.outputs.map((slot) => ({
      format: slot.format,
      role: slot.role,
      state: slot.state,
    })),
  }
}

/**
 * Resolves one `artifact_ref` result with the given principal context through S1's resolver and
 * fails soft into the presentation: any `ArtifactError` (no owner context, inaccessible
 * reference) becomes the neutral `unavailable` marker instead of aborting the caller's loop,
 * prompt, or response. Unexpected errors are bugs and travel unchanged.
 */
export async function loadTaskArtifactRefPresentation(
  row: ArtifactTaskResultRow,
  ctx: ArtifactCtx,
  service?: Pick<ArtifactReadPort, 'resolve'>
): Promise<TaskArtifactRefPresentation> {
  const payload = parseTaskArtifactRefPayload(row.content_json)
  if (payload === null) {
    return { availability: 'invalid_payload', artifact_ref: null, revision_ref: null }
  }
  try {
    const view = await resolveArtifactResultReference(row, ctx, service)
    return projectTaskArtifactRefPresentation(payload, view)
  } catch (error) {
    if (error instanceof ArtifactError) {
      return {
        availability: 'unavailable',
        artifact_ref: payload.artifact_ref,
        revision_ref: payload.revision_ref,
      }
    }
    throw error
  }
}

/**
 * Load-time lift for prompt/context renderers: every `artifact_ref` row gains a human-readable
 * `artifact_ref_view` (title + revision + DB-vocabulary output states) resolved with the run
 * human's owner authority, so the model never has to re-derive a uuid payload. Rows of other
 * result types pass through unchanged, and an unreadable reference still yields a row — with
 * the neutral marker, never with a thrown error mid-prompt. `service` is the Contract-1 read
 * port seam (defaults to the artifact resolver's singleton); tests inject a fake here.
 */
export async function attachArtifactRefViewsToResults<
  T extends ArtifactTaskResultRow & {
    readonly artifact_ref_view?: TaskArtifactRefPresentation
  },
>(
  results: readonly T[],
  owner: { tenantId: string; ownerUserId: string | null; agentId?: string | null },
  service?: Pick<ArtifactReadPort, 'resolve'>
): Promise<T[]> {
  if (!results.some((row) => row.result_type === 'artifact_ref')) {
    return [...results]
  }
  const ctx: ArtifactCtx = {
    tenant_id: owner.tenantId,
    owner_user_id: owner.ownerUserId,
    agent_id: owner.agentId ?? null,
  }
  return Promise.all(
    results.map(async (row) => {
      if (row.result_type !== 'artifact_ref') return row
      const artifactRefView = await loadTaskArtifactRefPresentation(row, ctx, service)
      return { ...row, artifact_ref_view: artifactRefView }
    })
  )
}
