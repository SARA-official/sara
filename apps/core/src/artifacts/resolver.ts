/**
 * PPW-102 identity §5: the artifact_ref resolver for task results. `task_result.result_type =
 * 'artifact_ref'` has no Core-side resolver anywhere yet (ppw-103 §11.3 gap finding) — this is it.
 * It reads the durable reference from the result row and hands it to CanonicalArtifactService.resolve,
 * so consumers (TaskContextService, prompt.ts, context.ts, TaskService, routes/tasks, executePlan —
 * the mapping-§2 pull list) go through the one scope-checking path instead of raw SQL.
 *
 * Every failure is a thrown ArtifactError, never a null: REFERENCE_NOT_ACCESSIBLE covers foreign
 * tenant, foreign owner, soft delete, a missing current revision and a non-artifact_ref result
 * (ppw-103 §9 must-reject list); OWNER_CONTEXT_REQUIRED fires inside resolve without any agent
 * fallback (identity §5, spec/02:51).
 */

import type { ArtifactReadPort } from './ports'
import type { ArtifactCtx, ArtifactTaskResultRow } from './types'
import { ArtifactError } from './types'
import { canonicalArtifactService } from './service'

/** The artifact_ref result vocabulary of `task_result.result_type` (schemas.ts task-result union). */
export const ARTIFACT_RESULT_TYPE = 'artifact_ref'

/** The seam S8/S9 can substitute in tests; the production default is the module singleton. */
export type ArtifactReferenceReader = Pick<ArtifactReadPort, 'resolve'>

/**
 * Resolve one task_result row of result_type='artifact_ref' to the owner's artifact view.
 * The reference travels in `content_json.artifact_ref` (canonical) with `content` as the
 * plain-text fallback; both must name an `art_` public id or an instance uuid inside the
 * caller's own tenant. A persisted revision_ref pins that exact revision; an invalid explicit
 * pin must never fall back to the current head.
 */
export async function resolveArtifactResultReference(
  result: ArtifactTaskResultRow,
  ctx: ArtifactCtx,
  reader: ArtifactReferenceReader = canonicalArtifactService
): ReturnType<ArtifactReadPort['resolve']> {
  if (result.result_type !== ARTIFACT_RESULT_TYPE) {
    throw new ArtifactError(
      'REFERENCE_NOT_ACCESSIBLE',
      `resolveArtifactResultReference only serves result_type='${ARTIFACT_RESULT_TYPE}'.`,
      { result_type: result.result_type }
    )
  }
  if (result.tenant_id !== ctx.tenant_id) {
    // A foreign row was handed to a scoped call; refuse before the reference is even read.
    throw new ArtifactError(
      'REFERENCE_NOT_ACCESSIBLE',
      'The task result belongs to a different tenant.',
      { result_id: result.id }
    )
  }
  const ref = artifactReferenceFromResult(result)
  if (ref === null) {
    throw new ArtifactError(
      'REFERENCE_NOT_ACCESSIBLE',
      'The artifact_ref result carries no reference in content_json.artifact_ref or content.',
      { result_id: result.id }
    )
  }
  const payload: unknown = result.content_json
  if (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    Object.prototype.hasOwnProperty.call(payload, 'revision_ref')
  ) {
    const revisionRef = (payload as Record<string, unknown>).revision_ref
    if (typeof revisionRef !== 'string') {
      throw new ArtifactError(
        'REFERENCE_NOT_ACCESSIBLE',
        'The artifact_ref result carries an invalid revision reference.',
        { result_id: result.id }
      )
    }
    return reader.resolve(ref, ctx, revisionRef.trim())
  }
  return reader.resolve(ref, ctx)
}

/** Extract the reference: the typed content_json member first, then a trimmed content fallback. */
function artifactReferenceFromResult(result: ArtifactTaskResultRow): string | null {
  const payload: unknown = result.content_json
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    const candidate = (payload as Record<string, unknown>).artifact_ref
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  const text = result.content?.trim() ?? ''
  return text.length > 0 ? text : null
}
