/**
 * The one result a task detail drawer draws, and the gap count on it.
 *
 * A task can carry several results — a draft an agent superseded, the final one it settled on. The
 * drawer draws one, and the choice is stated here rather than left to whatever order the backend
 * returned: a `final` result wins over any other, and among equals the most recently updated wins.
 * A drawer that drew the newest row regardless of status would show a superseded draft above the
 * final answer whenever a superseding write touched the older row last.
 *
 * The gap count is the backend's own judgement, summed. Nothing here decides what a gap is.
 */

import type { TaskResult, TaskResultValidation } from '@/lib/api/tasks'

/** The `art_` + 22 alphabet of S1's public ids (`public-id.ts`, Crockford minus i, l, o, 0, 1, 9). */
const ARTIFACT_REF_RE = /^art_[abcdefghjkmnpqrstuvwxyz2345678]{22}$/u

/** Identity-contract correction 2026-09-28: `revision_ref` is the revision's uuid primary key —
    no rev_-prefixed format exists on disk. The browser knows the shape only to refuse rendering a
    reference this build could not address; it never mints or repairs one. */
const REVISION_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const ARTIFACT_REF_SCHEMA = 'task-artifact-ref.v1'

export interface TaskArtifactRefPayload {
  artifact_ref: string
  revision_ref: string
}

/**
 * The persisted bridge payload of an `artifact_ref` result (PPW-301), or null when the row does
 * not carry a complete, addressable reference. Null means the pane falls back to the plain card:
 * a malformed reference is never rendered as a guessed artifact and never hidden either — the
 * title and status stay visible. Mirrors the backend parser in `services/taskArtifactBridge.ts`
 * so the two surfaces agree on the exact same shape.
 */
export function readTaskArtifactRefPayload(result: TaskResult): TaskArtifactRefPayload | null {
  if (result.result_type !== 'artifact_ref') return null
  const content = result.content_json
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return null
  if (content.schema !== ARTIFACT_REF_SCHEMA) return null
  const artifactRef = content.artifact_ref
  const revisionRef = content.revision_ref
  if (typeof artifactRef !== 'string' || !ARTIFACT_REF_RE.test(artifactRef)) return null
  if (typeof revisionRef !== 'string' || !REVISION_REF_RE.test(revisionRef)) return null
  return { artifact_ref: artifactRef, revision_ref: revisionRef }
}

/** Result statuses, ranked. A higher rank is drawn in preference to a lower one. */
const STATUS_RANK: Record<string, number> = {
  final: 2,
  draft: 1,
  superseded: 0,
}

const UNRANKED = -1

/** The status chip's key, relative to `tasks.detail.result`. Closed: an unknown status draws none. */
const STATUS_KEY: Record<string, string> = {
  draft: 'status.draft',
  final: 'status.final',
  superseded: 'status.superseded',
}

/** Who wrote it, by kind. The store carries ids and no name, and an id is not copy (UI-004). */
export function resultAuthorKey(result: TaskResult): string {
  if (result.created_by_agent_id) return 'author.agent'
  if (result.created_by_user_profile_id) return 'author.user'
  return 'author.unknown'
}

export function resultStatusKey(result: TaskResult): string | null {
  return STATUS_KEY[result.status] ?? null
}

export function selectTaskResult(results: readonly TaskResult[]): TaskResult | null {
  let chosen: TaskResult | null = null

  for (const candidate of results) {
    if (!chosen) {
      chosen = candidate
      continue
    }

    const candidateRank = STATUS_RANK[candidate.status] ?? UNRANKED
    const chosenRank = STATUS_RANK[chosen.status] ?? UNRANKED
    if (candidateRank > chosenRank) {
      chosen = candidate
      continue
    }
    if (candidateRank < chosenRank) continue

    if (Date.parse(candidate.updated_at) > Date.parse(chosen.updated_at)) chosen = candidate
  }

  return chosen
}

/** Everything the backend named as missing, counted. Zero means it found nothing missing. */
export function countResultGaps(validation: TaskResultValidation | undefined): number {
  if (!validation) return 0
  return (
    validation.missing_context_sources.length +
    validation.missing_result_fields.length +
    validation.missing_sections.length
  )
}
