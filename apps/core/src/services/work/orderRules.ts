import { sql, type Kysely, type Transaction } from 'kysely'
import type { WorkOrderOutcome } from '@sara/contracts'

import type { Database, OrderVerdict } from '../../config/database'
import type { RequestActorContext } from '../logging/types'
import { OWNER_RELEASE_REQUIRED } from './orderState'
import { decidesAsOwner, isPersonAsEmployee, ownersChoiceOf } from './ownerDecides'
import { releaseSessions } from './sessionOrders'
import { endAcceptances } from './workAttempts'
import { WorkError } from './workErrors'

/**
 * The rules of an order (a task with an order number), as TaskService applies them. An ordinary
 * task never gets here. What the database holds itself is listed in migration V20261223230100.
 */

/** Order fields a writer may set besides the ordinary task fields. */
export interface OrderFieldsInput {
  workTopicId?: string | null
  why?: string | null
  how?: string | null
  isIncident?: boolean
  sessionMode?: 'automatic' | 'continue' | 'new'
  acceptanceBy?: 'inherit' | 'owner' | 'employee'
  acceptorAgentId?: string | null
  /** Does the owner still release what an employee has accepted? null = as the Thema says. */
  ownerReleaseRequired?: boolean | null
  /** What is unsure about a proposal (`origin.note` in the contract). */
  originNote?: string | null
  /** A login (its profile id) or an employee; goes with a waiting status. */
  waitingFor?: { type: 'user_profile' | 'agent'; id: string } | null
}

/**
 * Not a proposal waiting in the inbox of a project. For lists that show a person his open work
 * (Heute, chat overviews): a proposal is no work before somebody has accepted it. Its own place is
 * the Eingang of the project. A task an employee opened elsewhere is not affected.
 */
export const notInProjectInbox = (alias: 't' | 'task') => sql<boolean>`NOT (${sql.ref(`${alias}.order_no`)} IS NOT NULL
  AND ${sql.ref(`${alias}.outcome`)} IS NULL AND coalesce(${sql.ref(`${alias}.review_state`)} = 'not_reviewed', false))`

/** Why an order is closed; only together with a status that closes it. */
export interface OrderResultInput {
  outcome: WorkOrderOutcome
  reason: string | null
  /** The owner accepts although something is missing. */
  gapNote: string | null
}

export async function orderFieldColumns(
  trx: Transaction<Database>,
  tenantId: string,
  input: OrderFieldsInput
): Promise<Record<string, unknown>> {
  const columns: Record<string, unknown> = {}
  if (input.workTopicId !== undefined) {
    if (input.workTopicId) await requireOpenTopic(trx, tenantId, input.workTopicId)
    columns.work_topic_id = input.workTopicId
  }
  if (input.why !== undefined) columns.why = input.why
  if (input.how !== undefined) columns.how = input.how
  if (input.isIncident !== undefined) columns.is_incident = input.isIncident
  if (input.sessionMode !== undefined) columns.session_mode = input.sessionMode
  if (input.acceptanceBy !== undefined) {
    columns.acceptance_by = input.acceptanceBy
    if (input.acceptanceBy !== 'employee') columns.acceptor_agent_id = null
  }
  if (input.acceptorAgentId !== undefined) {
    if (input.acceptorAgentId) {
      const agent = await trx.selectFrom('agent').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', input.acceptorAgentId).executeTakeFirst()
      if (!agent) throw new WorkError('Employee not found', 'WORK_ACTOR_NOT_FOUND', 404)
      columns.acceptance_by = 'employee'
    }
    columns.acceptor_agent_id = input.acceptorAgentId
  }
  if (input.ownerReleaseRequired !== undefined) columns.owner_release_required = input.ownerReleaseRequired
  if (input.originNote !== undefined) columns.origin_ref = input.originNote
  if (input.waitingFor !== undefined) {
    columns.waiting_for_object_type = input.waitingFor?.type ?? null
    columns.waiting_for_object_id = input.waitingFor?.id ?? null
  }
  return columns
}

export async function requireOpenTopic(db: Kysely<Database>, tenantId: string, topicId: string): Promise<void> {
  const topic = await db.selectFrom('work_topic').select('archived_at')
    .where('tenant_id', '=', tenantId).where('id', '=', topicId).executeTakeFirst()
  if (!topic) throw new WorkError('Thema not found', 'WORK_TOPIC_NOT_FOUND', 404)
  if (topic.archived_at) throw new WorkError('This Thema is archived.', 'WORK_TOPIC_ARCHIVED')
}

export function assertOrderFieldsUnlocked(lockedAt: Date | null | undefined): void {
  if (!lockedAt) return
  throw new WorkError(
    'Work on this order has begun. Set it back to open before changing what it asks for.',
    'WORK_ORDER_FIELDS_LOCKED'
  )
}

type ExistingOrder = {
  id: string
  initiative_id: string | null
  status: string
  outcome: WorkOrderOutcome | null
  fields_locked_at: Date | null
  owner_release: 'pending' | 'released' | 'not_needed' | null
}

/**
 * Columns that follow from a change of the working state: result, closing time, lock, release by
 * the owner. Every verdict is recorded here, whichever way the change came in. The transitions are
 * listed in ABNAHME.md (evidence folder of 2026-12-24) and tested in `order-states`.
 */
export async function orderStatusColumns(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    order: ExistingOrder
    nextStatus: string
    /** The next column is one for waiting: an acceptance that asks something goes on. */
    waits: boolean
    result: OrderResultInput | undefined
    /** Sent back with a reason: the next run begins. */
    returned: { reason: string } | undefined
    actor: RequestActorContext | undefined
  }
): Promise<Record<string, unknown>> {
  const { order, nextStatus, result, returned, tenantId } = input
  const closes = nextStatus === 'done' || nextStatus === 'cancelled'
  const byEmployee = input.actor?.actorType === 'ai_employee'
  /** Maintenance without a person or an employee behind it judges nothing. */
  const judges = byEmployee || input.actor?.actorType === 'user'
  const record = async (verdict: OrderVerdict['result'], reason: string | null) => {
    const { DeliveryAcceptanceService } = await import('../DeliveryAcceptanceService')
    await new DeliveryAcceptanceService(trx).recordOrderDecision(trx, {
      tenantId, taskId: order.id, verdict, reason, actor: { ...input.actor!, tenantId: input.actor!.tenantId ?? tenantId },
    })
  }
  if (!input.waits && nextStatus !== 'review') {
    await endAcceptances(trx, tenantId, order.id, byEmployee && (result || returned) ? input.actor!.actorId : null)
  }
  // A question keeps the session at its order; otherwise the builder stays while it is built, the acceptor while it is judged.
  if (!input.waits) await releaseSessions(trx, tenantId, order.id, nextStatus === 'review' ? 'acceptance' : nextStatus === 'in_progress' ? 'work' : null)
  if (order.outcome) {
    if (closes) {
      if (order.owner_release === 'pending' && nextStatus === order.status && result?.outcome === 'accepted') {
        await assertMayBeReleased(trx, input)
        await record('released', result.gapNote)
        return { owner_release: 'released', ...(result.gapNote ? { closed_reason: result.gapNote } : {}) }
      }
      // Another label for the same end (for example a second closed column) keeps the result.
      if (nextStatus === order.status && (!result || result.outcome === order.outcome)) return {}
      throw new WorkError('The order already has a result. Reopen it first.', 'WORK_ORDER_HAS_RESULT')
    }
    if (returned) await record('returned', returned.reason)
    else if (order.outcome === 'accepted' && judges) await record('reopened', null)
    return { outcome: null, closed_at: null, closed_reason: null, owner_release: null, ...lockColumns(order, nextStatus) }
  }
  if (returned) await record('returned', returned.reason)
  if (!closes) return lockColumns(order, nextStatus)

  // Without an explicit result (a card dropped into a closed column) the column says which it is.
  const outcome = result?.outcome ?? (nextStatus === 'done' ? 'accepted' : 'cancelled')
  const closed = { outcome, closed_at: new Date(), closed_reason: result?.gapNote ?? result?.reason ?? null }
  if (outcome === 'accepted') {
    const byOwner = await assertMayBeAccepted(trx, input) === 'owner'
    await record(byOwner ? 'released' : 'accepted', result?.gapNote ?? null)
    return { ...closed, owner_release: byOwner ? 'released' : await ownerStillReleases(trx, tenantId, order.id) ? 'pending' : 'not_needed' }
  }
  // Work that had begun was judged; before that there was nothing to judge.
  if (outcome === 'faulty' && order.fields_locked_at && judges) await record('faulty', result?.reason ?? null)
  return closed
}

/** The setting counts as it stands at the acceptance; a later change does not touch what was accepted. */
async function ownerStillReleases(trx: Transaction<Database>, tenantId: string, orderId: string): Promise<boolean> {
  const { rows } = await sql<{ required: boolean }>`SELECT ${OWNER_RELEASE_REQUIRED} AS required
    FROM task t WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${orderId}::uuid`.execute(trx)
  return rows[0]!.required
}

/** What an employee has accepted is released by the owner alone. */
async function assertMayBeReleased(trx: Transaction<Database>, input: Parameters<typeof assertMayBeAccepted>[1]): Promise<void> {
  if (await decidesAsOwner(trx, input.tenantId, input.order.initiative_id, input.actor)) {
    await assertMayBeAccepted(trx, input)
    return
  }
  throw new WorkError('Only the owner of the project releases an accepted order.', 'WORK_OWNER_ONLY', 403)
}

/** From the first attempt on the task stays what it was; going back to open ends the attempt. */
function lockColumns(order: ExistingOrder, nextStatus: string): Record<string, unknown> {
  if (nextStatus === 'backlog' || nextStatus === 'todo') return { fields_locked_at: null }
  return order.fields_locked_at ? {} : { fields_locked_at: new Date() }
}

async function assertMayBeAccepted(
  trx: Transaction<Database>,
  input: { tenantId: string; order: ExistingOrder; result: OrderResultInput | undefined; actor: RequestActorContext | undefined }
): Promise<'owner' | 'employee'> {
  const actor = input.actor
  if (!actor || (actor.actorType !== 'user' && actor.actorType !== 'ai_employee')) {
    throw new WorkError('Only a person or an employee can accept an order.', 'WORK_OWNER_ONLY', 403)
  }
  const checks = await trx.selectFrom('task_acceptance_criterion')
    .select(['met', 'evidence_text', 'evidence_url', 'evidence_run_id'])
    .where('tenant_id', '=', input.tenantId).where('task_id', '=', input.order.id).execute()

  if (await decidesAsOwner(trx, input.tenantId, input.order.initiative_id, actor)) {
    const open = checks.filter((check) => !check.met).length
    if (open > 0 && !input.result?.gapNote) {
      throw new WorkError(
        `${open} of ${checks.length} checks are not met. Accepting it anyway needs a note on what is missing.`,
        'WORK_ORDER_GAP_NOTE_REQUIRED', 409, { open, total: checks.length }
      )
    }
    return 'owner'
  }

  // Besides the owner only the employee named for it accepts, and only what is proven. Evidence of
  // an earlier attempt proves nothing.
  if (actor.actorType !== 'ai_employee' || isPersonAsEmployee()
    || (await ownersChoiceOf(trx, input.tenantId, input.order.id))?.acceptorAgentId !== actor.actorId) {
    throw new WorkError('Only the owner of the project, or the employee named for it, accepts this order.',
      'WORK_OWNER_ONLY', 403)
  }
  const latest = await trx.selectFrom('agent_session_run as run')
    .innerJoin('agent_session as session', (join) => join
      .onRef('session.id', '=', 'run.session_id').onRef('session.tenant_id', '=', 'run.tenant_id'))
    .select('run.id')
    .where('run.tenant_id', '=', input.tenantId)
    .where('session.source_entity_type', '=', 'task')
    .where('session.source_entity_id', '=', input.order.id)
    .where(sql<boolean>`run.run_purpose IS DISTINCT FROM 'acceptance'`)
    .orderBy('run.started_at', 'desc').limit(1).executeTakeFirst()
  const open = checks.filter((check) => !check.met || !(check.evidence_text || check.evidence_url)
    || (latest !== undefined && check.evidence_run_id !== null && check.evidence_run_id !== latest.id)).length
  if (open > 0 || checks.length === 0) {
    throw new WorkError(
      `${open} of ${checks.length} checks are not met with evidence.`, 'WORK_ORDER_CHECKS_OPEN', 409,
      { open, total: checks.length }
    )
  }
  return 'employee'
}

export async function followsOrderRules(
  db: Kysely<Database>, tenantId: string, initiativeId: string | null
): Promise<boolean> {
  if (!initiativeId) return false
  const project = await db.selectFrom('initiative').select('order_rules')
    .where('tenant_id', '=', tenantId).where('id', '=', initiativeId).executeTakeFirst()
  return project?.order_rules === true
}
