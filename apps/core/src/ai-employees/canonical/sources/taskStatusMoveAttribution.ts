import { agentSessionScope, getLatestSuccessfulTaskStatusMoveAt, listProvenTaskStatusMoveAttributionsPage } from '../../../db/repositories/agentSession'
import { sql } from 'kysely'
import type { getDatabase } from '../../../config/database'

type Db = ReturnType<typeof getDatabase>

export interface ProvenCanonicalTaskStatusMoveAttribution {
  agentId: string
  activityId: string
  revisionId: string
  auditAt: Date
  stepStartedAt: Date
  stepCompletedAt: Date
  /** Chat status changes retain their authenticated requester as a human author. */
  requesterUserId?: string
}

type TaskStatusMoveQueryParams = { tenantId: string; taskId: string; agentId: string }

/** Preserve the existing actor-aware trigger fence: a successful same-agent step is authoritative. */
export async function loadLatestSuccessfulTaskStatusMoveAt(
  db: Db,
  params: TaskStatusMoveQueryParams
): Promise<Date | null> {
  return getLatestSuccessfulTaskStatusMoveAt(agentSessionScope(params.tenantId, db), params)
}

/**
 * Return only Task status changes that are tied to a successful canonical-agent status-move step
 * in the exact task session, or an explicitly selected Chat session with its authenticated
 * turn/thread binding. Chat proofs retain the requester instead of omitting human authorship.
 * Audit timestamps must fall inside the persisted step interval; when
 * `mustSpanAt` is supplied, the persisted run must also span that timestamp. No current-time
 * freshness heuristic is used.
 */
export async function loadProvenCanonicalTaskStatusMoveAttributions(
  db: Db,
  params: {
    tenantId: string
    taskId: string
    sessionId: string
    agentId: string
    after?: Date
    mustSpanAt?: Date
    /** Authorship only; the Task lifecycle caller never enables this path. */
    chat?: boolean
  }
): Promise<ProvenCanonicalTaskStatusMoveAttribution[]> {
  const rows: Awaited<ReturnType<typeof listProvenTaskStatusMoveAttributionsPage>>['rows'] = []
  let after: string | null = null
  do {
    const page = await listProvenTaskStatusMoveAttributionsPage(agentSessionScope(params.tenantId, db), params, { after, size: Math.min(100, 2_000 - rows.length) })
    rows.push(...page.rows)
    after = page.next
    if (rows.length >= 2_000) break
  } while (after)
  const seenAuditRevisions = new Set<string>()
  const attributions: ProvenCanonicalTaskStatusMoveAttribution[] = []
  for (const row of rows) {
    // Kysely retains nullable column types despite the SQL predicates. Missing durable bounds
    // cannot prove authorship; keep the corresponding input visible rather than asserting it away.
    if (!row.stepStartedAt || !row.stepCompletedAt || (params.chat && !row.requesterUserId)) continue
    const identity = `${row.activityId}:${row.revisionId}`
    if (seenAuditRevisions.has(identity)) continue
    seenAuditRevisions.add(identity)
    attributions.push({
      agentId: row.agentId,
      activityId: row.activityId,
      revisionId: row.revisionId,
      auditAt: row.auditAt,
      stepStartedAt: row.stepStartedAt,
      stepCompletedAt: row.stepCompletedAt,
      ...(params.chat && row.requesterUserId ? { requesterUserId: row.requesterUserId } : {}),
    })
  }
  return attributions
}
