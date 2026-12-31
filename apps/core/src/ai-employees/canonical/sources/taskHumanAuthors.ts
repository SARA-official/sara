import { normalizeLegacyToolName, withLegacyToolNames } from '@sara/contracts'
import { agentSessionScope, listTaskHumanAuthorProofStepsPage } from '../../../db/repositories/agentSession'
import { sql } from 'kysely'
import { loadProvenCanonicalTaskStatusMoveAttributions } from './taskStatusMoveAttribution'
import { LABELLED_OUTPUT_FIELDS } from '../tools/executor/principalMailExposure'
import {
  CONTENT_PROOF_TOOLS,
  contentHash,
  readContentProof,
  type ContentProof,
  type ContentProofTable,
} from '../tools/executor/agentContentProof'

type Db = { selectFrom: (...args: any[]) => any }

/** One proven human author, or a bounded-history notice, for task-rendered content. */
export interface TaskHumanAuthor {
  /** Auth id of the author. `null` means authorship is unknown, not that it is foreign. */
  userId: string | null
  at: Date | null
  kind: 'comment' | 'change' | 'creator' | 'subtask' | 'result' | 'child' | 'history_limit'
}

export const MAX_AUDIT_ROWS = 2_000
/** A CoreEngine journal row is searched this close to the subtask it created (indexed range). */
const JOURNAL_WINDOW_MS = 60_000
// Runtime waits close with `now` captured before writing the comment and provenance in the
// same transaction (runtimeAuthority.ts:415/668); allow that audit write to finish afterward.
const RUNTIME_WAIT_AUDIT_GRACE_MS = 5000
const RUNTIME_WAIT_TOOLS = new Set(['person_question_ask', 'task_wait'])

interface ProvenRow {
  id: string
  hash: string
  proofs: ContentProof[]
}

/**
 * Every proven human author of content a task run renders, over the task's lifetime or since
 * `since`. Agent- and system-authored content is left out. Unknown authorship is retained as
 * unknown and does not prove that another workspace member wrote the content:
 *
 * - comments by a workspace member (resolved to the auth id; deleted ones count — their text may
 *   already be in a session transcript). Ask replies are comments;
 * - the audit trail of the task, its subtasks and its child tasks (looked up by their known ids).
 *   A row that CoreEngine journaled (a `coreengine_command` activity with the same trace and actor)
 *   is trusted for its actor type: a user is that user, an agent or system is not a human. A row
 *   CoreEngine did not journal came from a direct service path whose actor header a caller
 *   controls, so its actor counts as an author whatever its type unless an exact successful native
 *   status step or result-writer provenance-only annotation proves agent authorship; a task CREATION outside
 *   CoreEngine (`cloneTask`) is unprovable. More rows than can be checked is unprovable too;
 * - the human creator of the task (lifetime only; also covers tasks older than the audit trail);
 * - subtasks and results: human edits are attributed by the audit above. Older rows without
 *   editor identity still need content proofs, not timestamps. Every agent write records
 *   the content hash before and after it (`agentContentProof.ts`); the chain from the creation to
 *   the current row must be unbroken. A subtask a human created through CoreEngine starts the
 *   chain at the content its journal row recorded; a result a human created is theirs only while
 *   it was never changed. A gap, a mismatch or a missing proof is unknown;
 * - child tasks: their creator column (and their audit rows above).
 */
export async function loadTaskHumanAuthors(
  db: Db,
  tenantId: string,
  taskId: string,
  since: Date | null = null
): Promise<TaskHumanAuthor[]> {
  const anyDb = db as any
  let comments = anyDb
    .selectFrom('task_comment as comment')
    .leftJoin('user_profiles as author', (join: any) =>
      join
        .onRef('author.id', '=', 'comment.author_user_profile_id')
        .onRef('author.tenant_id', '=', 'comment.tenant_id')
    )
    .select(['author.user_id as author_user_id', 'comment.created_at as created_at'])
    .where('comment.tenant_id', '=', tenantId)
    .where('comment.task_id', '=', taskId)
    .where('comment.author_user_profile_id', 'is not', null)
  if (since) comments = comments.where('comment.created_at', '>', since)

  const creator = since
    ? Promise.resolve(undefined)
    : anyDb
        .selectFrom('task as task')
        .leftJoin('user_profiles as creator', (join: any) =>
          join
            .onRef('creator.id', '=', 'task.created_by_user_profile_id')
            .onRef('creator.tenant_id', '=', 'task.tenant_id')
        )
        .select([
          'task.created_by_user_profile_id as created_by_user_profile_id',
          'creator.user_id as creator_user_id',
          'task.created_at as created_at',
        ])
        .where('task.tenant_id', '=', tenantId)
        .where('task.id', '=', taskId)
        .executeTakeFirst()

  const subtasks = anyDb
    .selectFrom('task_subtask as subtask')
    .select([
      'subtask.id as id',
      'subtask.title as title',
      'subtask.blocked_reason as blocked_reason',
      'subtask.created_at as created_at',
      'subtask.updated_at as updated_at',
    ])
    .where('subtask.tenant_id', '=', tenantId)
    .where('subtask.task_id', '=', taskId)

  const results = anyDb
    .selectFrom('task_result as result')
    .leftJoin('user_profiles as result_author', (join: any) =>
      join
        .onRef('result_author.id', '=', 'result.created_by_user_profile_id')
        .onRef('result_author.tenant_id', '=', 'result.tenant_id')
    )
    .select([
      'result.id as id',
      'result.title as title',
      'result.content as content',
      'result.content_json as content_json',
      'result.created_by_user_profile_id as created_by_user_profile_id',
      'result.created_by_agent_id as created_by_agent_id',
      'result.agent_session_id as agent_session_id',
      'result.agent_session_run_id as agent_session_run_id',
      'result.agent_session_step_id as agent_session_step_id',
      'result_author.user_id as author_user_id',
      'result.created_at as created_at',
      'result.updated_at as updated_at',
    ])
    .where('result.tenant_id', '=', tenantId)
    .where('result.task_id', '=', taskId)

  const children = anyDb
    .selectFrom('task as child')
    .leftJoin('user_profiles as child_creator', (join: any) =>
      join
        .onRef('child_creator.id', '=', 'child.created_by_user_profile_id')
        .onRef('child_creator.tenant_id', '=', 'child.tenant_id')
    )
    .select([
      'child.id as id',
      'child.created_by_user_profile_id as created_by_user_profile_id',
      'child.created_by_agent_id as created_by_agent_id',
      'child_creator.user_id as creator_user_id',
      'child.created_at as created_at',
    ])
    .where('child.tenant_id', '=', tenantId)
    .where('child.parent_task_id', '=', taskId)

  const agentSteps = (async () => {
    const rows: Awaited<ReturnType<typeof listTaskHumanAuthorProofStepsPage>>['rows'] = []
    const proofTools = withLegacyToolNames([...new Set([
      ...CONTENT_PROOF_TOOLS, ...Object.keys(LABELLED_OUTPUT_FIELDS), 'task_status_move',
    ])])
    let after: string | null = null
    do {
      const page = await listTaskHumanAuthorProofStepsPage(agentSessionScope(tenantId, anyDb), { taskId, proofTools }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()

  const [commentRows, creatorRow, subtaskRows, resultRows, childRows, stepRows] = await Promise.all(
    [
      comments.execute(),
      creator,
      subtasks.execute(),
      results.execute(),
      children.execute(),
      agentSteps,
    ]
  )
  const subtaskList = asRows(subtaskRows)
  const resultList = asRows(resultRows)
  const childList = asRows(childRows)

  // The audit trail, restricted to the rows this task renders by their known ids.
  let changes = anyDb
    .selectFrom('audit_revisions as revision')
    .innerJoin('audit_activity as activity', 'activity.id', 'revision.activity_id')
    .select([
      'revision.id as revision_id',
      'revision.record_pk as record_pk',
      'activity.source as source',
      'activity.action as action',
      'activity.status as audit_status',
      'activity.entity_type as entity_type',
      'activity.entity_id as entity_id',
      sql<boolean>`revision.before = '{}'::jsonb AND revision.after = '{}'::jsonb
        AND cardinality(revision.changed_fields) = 0`.as('no_content_change'),
      sql<boolean>`revision.patch - 'principal_mail_provenance' = '{}'::jsonb`.as('provenance_only_patch'),
      sql<unknown>`revision.patch -> 'principal_mail_provenance'`.as('principal_mail_provenance'),
      'activity.actor_id as actor_id',
      'activity.actor_type as actor_type',
      'activity.created_at as created_at',
      'revision.table_name as table_name',
      'revision.op as op',
      sql<boolean>`exists (
        select 1 from audit_activity as journal
        where journal.tenant_id = activity.tenant_id
          and journal.trace_id = activity.trace_id
          and journal.actor_id = activity.actor_id
          and journal.entity_type = 'coreengine_command'
          and journal.source like 'coreengine:%'
          and abs(extract(epoch from (journal.created_at - activity.created_at))) < 120
      )`.as('coreengine_backed'),
    ])
    .where('revision.tenant_id', '=', tenantId)
    .where((eb: any) => {
      const branches = [
        eb.and([
          eb('revision.table_name', '=', 'task'),
          eb('revision.record_pk', 'in', [taskId, ...childList.map((row) => String(row.id))]),
        ]),
      ]
      if (resultList.length > 0) {
        branches.push(eb.and([
          eb('revision.table_name', '=', 'task_result'),
          eb('revision.record_pk', 'in', resultList.map(row => String(row.id))),
        ]))
      }
      if (subtaskList.length > 0) {
        branches.push(
          eb.and([
            eb('revision.table_name', '=', 'task_subtask'),
            eb(
              'revision.record_pk',
              'in',
              subtaskList.map((row) => String(row.id))
            ),
          ])
        )
      }
      return eb.or(branches)
    })
    .orderBy('activity.created_at', 'desc')
    .limit(MAX_AUDIT_ROWS + 1)
  if (since) changes = changes.where('activity.created_at', '>', since)

  const proofs = asRows(stepRows)
    .map((row) => readContentProof(typeof row.tool_result === 'string' ? row.tool_result : null))
    .filter((proof): proof is ContentProof => proof !== null)
  const proofsFor = (table: ContentProofTable, id: string) =>
    proofs.filter((proof) => proof.table === table && proof.id === id)

  const agentCreatedSubtasks = new Set(
    subtaskList
      .map((row) => String(row.id))
      .filter((id) => proofsFor('task_subtask', id)[0]?.before === null)
  )
  const [changeRows, journal] = await Promise.all([
    changes.execute(),
    loadSubtaskCreationJournal(
      anyDb,
      tenantId,
      subtaskList.filter((row) => !agentCreatedSubtasks.has(String(row.id)))
    ),
  ])

  const sinceMs = since ? since.getTime() : Number.NEGATIVE_INFINITY
  const authors: TaskHumanAuthor[] = []
  const add = (author: TaskHumanAuthor) => {
    if (author.at && author.at.getTime() <= sinceMs) return
    authors.push(author)
  }

  for (const row of asRows(commentRows)) {
    add({ userId: asString(row.author_user_id), at: asDate(row.created_at), kind: 'comment' })
  }

  const fetchedAuditRows = asRows(changeRows)
  const auditHistoryBounded = fetchedAuditRows.length > MAX_AUDIT_ROWS
  const auditRows = fetchedAuditRows.slice(0, MAX_AUDIT_ROWS)
  // The status mover has its own transactional audit path, without a CoreEngine command row.
  // Reuse its existing exact step/audit proof; an actor-type header alone never clears content.
  const statusMoveActors = new Set(auditRows.filter(row => row.coreengine_backed !== true &&
    row.actor_type === 'ai_employee').map(row => asString(row.actor_id)).filter(Boolean))
  const renderedTaskIds = new Set([taskId, ...childList.map(row => String(row.id))])
  const statusMoveSessions = new Map<string, { taskId: string; sessionId: string; agentId: string; chat?: boolean }>()
  for (const row of asRows(stepRows)) {
    const sessionId = asString(row.session_id), agentId = asString(row.agent_id)
    if (row.tool_key === 'task_status_move' && sessionId && agentId && statusMoveActors.has(agentId)) {
      if (row.source_entity_type === 'chat_thread') {
        // Only the root and direct children already rendered by this loader may gain proof.
        const targets = Array.isArray(row.status_task_ids) ? row.status_task_ids : []
        for (const target of targets) {
          if (typeof target === 'string' && renderedTaskIds.has(target)) {
            statusMoveSessions.set(`${sessionId}:${target}`, { taskId: target, sessionId, agentId, chat: true })
          }
        }
      } else {
        statusMoveSessions.set(sessionId, { taskId, sessionId, agentId })
      }
    }
  }
  const provenStatusMoves = (await Promise.all([...statusMoveSessions.values()].map(identity =>
    loadProvenCanonicalTaskStatusMoveAttributions(db, { tenantId, ...identity })
  ))).flat()
  const provenStatusAudits = new Map(provenStatusMoves.map(proof => [`${proof.revisionId}:${proof.agentId}`, proof]))
  for (const row of auditRows) {
    const at = asDate(row.created_at)
    if (row.coreengine_backed === true) {
      if (row.actor_type === 'user') add({ userId: asString(row.actor_id), at, kind: 'change' })
      continue
    }
    if (isProvenResultProvenance(row, taskId, asRows(stepRows), resultList, auditRows)) continue
    const statusProof = row.actor_type === 'ai_employee'
      ? provenStatusAudits.get(`${asString(row.revision_id)}:${asString(row.actor_id)}`) : undefined
    if (statusProof) {
      // A Chat action is still its human requester's action for private-mail authorship:
      // another member remains foreign even though SARA performed the status-only write.
      if (statusProof.requesterUserId) add({ userId: statusProof.requesterUserId, at, kind: 'change' })
      continue
    }
    // Outside CoreEngine the actor is whatever the caller's headers said: a creation there (a
    // clone) is unprovable, any other change counts as its stated actor whatever the type.
    const creation = row.table_name === 'task' && String(row.op).trim() === 'I'
    add({ userId: creation ? null : asString(row.actor_id), at, kind: 'change' })
  }
  if (auditHistoryBounded) {
    // Older instructions can still be on the task. Keep the detailed proof scan bounded,
    // but do not let a long history erase an authenticated editor.
    const editors = await changes.clearLimit().clearOrderBy().clearSelect()
      .select(['activity.actor_id as actor_id', sql<Date>`max(activity.created_at)`.as('created_at')])
      .where('activity.actor_type', '=', 'user')
      .where('revision.op', '=', 'U')
      .groupBy('activity.actor_id')
      .execute()
    for (const row of asRows(editors)) {
      add({ userId: asString(row.actor_id), at: asDate(row.created_at), kind: 'change' })
    }
    authors.push({ userId: null, at: null, kind: 'history_limit' })
  }

  const creatorRecord = creatorRow as Record<string, unknown> | undefined
  if (creatorRecord?.created_by_user_profile_id) {
    add({
      userId: asString(creatorRecord.creator_user_id),
      at: asDate(creatorRecord.created_at),
      kind: 'creator',
    })
  }

  for (const row of subtaskList) {
    const id = String(row.id)
    const at = asDate(row.updated_at)
    const current: ProvenRow = {
      id,
      hash: contentHash('task_subtask', row),
      proofs: proofsFor('task_subtask', id),
    }
    if (agentCreatedSubtasks.has(id)) {
      if (!chainHolds(current, null)) add({ userId: null, at, kind: 'subtask' })
      continue
    }
    const created = journal.get(id)
    if (!created) {
      add({ userId: null, at: asDate(row.created_at), kind: 'subtask' })
      continue
    }
    if (created.actorType === 'user') {
      add({ userId: created.actorId, at: asDate(row.created_at), kind: 'subtask' })
    }
    if (!chainHolds(current, created.hash)) add({ userId: null, at, kind: 'subtask' })
  }

  for (const row of resultList) {
    const id = String(row.id)
    const createdAt = asDate(row.created_at)
    const updatedAt = asDate(row.updated_at)
    const current: ProvenRow = {
      id,
      hash: contentHash('task_result', row),
      proofs: proofsFor('task_result', id),
    }
    if (row.created_by_agent_id) {
      // The agent's result is its own only while the proven chain from its creation holds.
      if (!chainHolds(current, null)) add({ userId: null, at: updatedAt, kind: 'result' })
      continue
    }
    add({
      userId: row.created_by_user_profile_id ? asString(row.author_user_id) : null,
      at: createdAt,
      kind: 'result',
    })
    const unchanged =
      current.proofs.length === 0 &&
      createdAt !== null &&
      updatedAt !== null &&
      updatedAt.getTime() <= createdAt.getTime()
    if (!unchanged) add({ userId: null, at: updatedAt, kind: 'result' })
  }

  for (const row of childList) {
    if (row.created_by_agent_id) continue
    add({
      userId: row.created_by_user_profile_id ? asString(row.creator_user_id) : null,
      at: asDate(row.created_at),
      kind: 'child',
    })
  }

  return authors
}

/** Proven human authors other than `principalAuthUserId`; unknown authorship is not foreign. */
export function foreignTaskHumanAuthors(
  authors: readonly TaskHumanAuthor[],
  principalAuthUserId: string
): TaskHumanAuthor[] {
  return authors.filter((author) => author.userId !== null && author.userId !== principalAuthUserId)
}

/**
 * The content chain of a row: every proven write starts from what the previous one left (the
 * first from `origin`, the content at creation; `null` for a row the agent created), and the row
 * still holds what the last one wrote. A row with no proof holds only if it still equals `origin`.
 */
function chainHolds(row: ProvenRow, origin: string | null): boolean {
  let expected = origin
  for (const proof of row.proofs) {
    if (proof.before !== expected) return false
    expected = proof.after
  }
  return expected !== null && row.hash === expected
}

/**
 * CoreEngine journal rows for subtasks a human created, looked up by the indexed
 * (tenant_id, created_at) range around each subtask's creation. The journal's result carries the
 * created subtask, whose content starts the subtask's proof chain.
 */
async function loadSubtaskCreationJournal(
  db: any,
  tenantId: string,
  subtasks: ReadonlyArray<Record<string, unknown>>
): Promise<Map<string, { actorType: string; actorId: string | null; hash: string }>> {
  const found = new Map<string, { actorType: string; actorId: string | null; hash: string }>()
  const windows = subtasks
    .map((row) => asDate(row.created_at))
    .filter((at): at is Date => at !== null)
  if (windows.length === 0) return found
  const rows = asRows(
    await db
      .selectFrom('action_log as journal')
      .select([
        'journal.actor_type as actor_type',
        'journal.actor_id as actor_id',
        'journal.result_json as result_json',
      ])
      .where('journal.tenant_id', '=', tenantId)
      .where((eb: any) =>
        eb.or(
          windows.map((at) =>
            eb.between(
              'journal.created_at',
              new Date(at.getTime() - JOURNAL_WINDOW_MS),
              new Date(at.getTime() + JOURNAL_WINDOW_MS)
            )
          )
        )
      )
      .where('journal.status', '=', 'success')
      .where(sql<boolean>`journal.intent_json::text like '%tasks.subtask.create%'`)
      .execute()
  )
  for (const subtask of subtasks) {
    const id = String(subtask.id)
    for (const row of rows) {
      const created = findObjectWithId(row.result_json, id)
      if (!created) continue
      found.set(id, {
        actorType: row.actor_type === 'user' ? 'user' : 'agent',
        actorId: asString(row.actor_id),
        hash: contentHash('task_subtask', created),
      })
      break
    }
  }
  return found
}

function findObjectWithId(value: unknown, id: string, depth = 0): Record<string, unknown> | null {
  if (depth > 8 || value === null || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObjectWithId(item, id, depth + 1)
      if (found) return found
    }
    return null
  }
  const record = value as Record<string, unknown>
  if (record.id === id && 'title' in record) return record
  for (const child of Object.values(record)) {
    const found = findObjectWithId(child, id, depth + 1)
    if (found) return found
  }
  return null
}

/**
 * A cheap fingerprint of everything the author set depends on, in one query: the task's version,
 * the newest comment, subtask, result and child change, and their counts (a hard delete changes a
 * count). The author set is recomputed only when it changes.
 */
export async function loadTaskContentFingerprint(
  db: Db,
  tenantId: string,
  taskId: string
): Promise<string | null> {
  const row = await (db as any)
    .selectFrom('task as task')
    .select([
      'task.updated_at as task_updated_at',
      sql`(select concat(count(*), '|', max(created_at)) from task_comment
           where tenant_id = task.tenant_id and task_id = task.id)`.as('comments'),
      sql`(select concat(count(*), '|', max(updated_at)) from task_subtask
           where tenant_id = task.tenant_id and task_id = task.id)`.as('subtasks'),
      sql`(select concat(count(*), '|', max(updated_at)) from task_result
           where tenant_id = task.tenant_id and task_id = task.id)`.as('results'),
      sql`(select concat(count(*), '|', max(updated_at)) from task as child
           where child.tenant_id = task.tenant_id and child.parent_task_id = task.id)`.as(
        'children'
      ),
    ])
    .where('task.tenant_id', '=', tenantId)
    .where('task.id', '=', taskId)
    .executeTakeFirst()
  return row ? JSON.stringify(row) : null
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

/** The provenance-only annotation is metadata from the exact successful canonical result writer.
 * It neither changes task content nor turns a human edit into an agent edit. */
function isProvenResultProvenance(
  audit: Record<string, unknown>, taskId: string,
  steps: Record<string, unknown>[], results: Record<string, unknown>[],
  audits: Record<string, unknown>[]
): boolean {
  const step = provenPrincipalMailStep(audit, taskId, steps)
  if (!step) return false
  if (step.tool_key !== 'task_result_create') return true
  return results.some(result => result.created_by_agent_id === audit.actor_id &&
    result.agent_session_id === step.session_id && (
      (result.agent_session_run_id === step.run_id && result.agent_session_step_id === step.step_id) ||
      updatedResultProvenanceHolds(step, result, steps, audits, taskId)
    ))
}

/** An update replaces the result's runtime pins, not its durable creation/content proofs. */
function updatedResultProvenanceHolds(
  create: Record<string, unknown>, result: Record<string, unknown>,
  steps: Record<string, unknown>[], audits: Record<string, unknown>[], taskId: string
): boolean {
  let expected: string | null = null
  let previousCompleted: Date | null = null
  for (const step of steps.slice(steps.indexOf(create))) {
    const proof = readContentProof(typeof step.tool_result === 'string' ? step.tool_result : null)
    if (!proof || proof.table !== 'task_result' || proof.id !== result.id) continue
    const started = asDate(step.started_at), completed = asDate(step.completed_at)
    if (step.agent_id !== create.agent_id || step.session_id !== create.session_id ||
      !started || !completed || (previousCompleted && started < previousCompleted) ||
      (step !== create && step.tool_key === 'task_result_create') ||
      proof.before !== expected || !proof.after ||
      !audits.some(audit => provenPrincipalMailStep(audit, taskId, steps) === step)) return false
    expected = proof.after
    previousCompleted = completed
    if (step.step_id === result.agent_session_step_id && step.run_id === result.agent_session_run_id) {
      return step !== create && expected === contentHash('task_result', result)
    }
  }
  return false
}

function provenPrincipalMailStep(
  audit: Record<string, unknown>, taskId: string, steps: Record<string, unknown>[]
): Record<string, unknown> | null {
  if (audit.actor_type !== 'ai_employee' || audit.source !== 'canonical-agent:principal-mail' ||
    audit.action !== 'update' || audit.audit_status !== 'success' ||
    audit.table_name !== 'task' || audit.record_pk !== taskId || String(audit.op).trim() !== 'U' ||
    audit.entity_type !== 'task' || audit.entity_id !== taskId ||
    audit.no_content_change !== true || audit.provenance_only_patch !== true) return null
  const provenance = audit.principal_mail_provenance
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return null
  const p = provenance as Record<string, unknown>
  const toolName = typeof p.tool_name === 'string' ? normalizeLegacyToolName(p.tool_name) : null
  if (p.kind !== 'principal_mail' || !toolName ||
    !Object.hasOwn(LABELLED_OUTPUT_FIELDS, toolName) ||
    !asString(p.step_id) || !asString(p.session_id) || !asString(p.run_id)) return null
  const step = steps.find(s => s.step_id === p.step_id && s.session_id === p.session_id &&
    s.run_id === p.run_id && s.agent_id === audit.actor_id &&
    typeof s.tool_key === 'string' && normalizeLegacyToolName(s.tool_key) === toolName &&
    s.step_status === 'completed')
  if (!step) return null
  const at = asDate(audit.created_at), started = asDate(step.started_at), completed = asDate(step.completed_at)
  const graceMs = RUNTIME_WAIT_TOOLS.has(toolName) ? RUNTIME_WAIT_AUDIT_GRACE_MS : 0
  return at && started && completed && at >= started &&
    at.getTime() <= completed.getTime() + graceMs ? step : null
}
