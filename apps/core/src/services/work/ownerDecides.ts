import { sql, type Kysely } from 'kysely'
import { WORK_QUESTION_TAG } from '@sara/contracts'

import type { Database } from '../../config/database'
import { actingGuest, getDatabaseTenantContext, recordedAuthor } from '../DatabaseTenantContext'
import type { RequestActorContext } from '../logging/types'
import { presentLogin, guestAccessService } from '../GuestAccessService'
import type { UpdateTaskInput } from '../TaskService'
import { NAMED_ACCEPTOR, OWNER_RELEASE_REQUIRED } from './orderState'
import { assertReadableHere } from './aiLock'
import { startFacts, type StartFacts } from './orderStart'
import { WorkError } from './workErrors'

/**
 * What waits for the owner of a project is decided by him: SARA and the employees read, comment
 * and recommend. TaskService asks here before every write to an order, so tools, chat, bulk moves,
 * scheduled runs, routes and commands all meet the same rule. The database cannot ask it: an
 * employee writes with the same role and the same user as the person it works for.
 */

/** Import of the work plan by command on the server; it may rewrite the proposals it wrote itself. */
export const WORK_IMPORT_SOURCE = 'work-import'

/** A person acts himself: signed in, and this request is still his. SARA in his chat is not him. */
function isPerson(actor: RequestActorContext | undefined): actor is RequestActorContext {
  return actor?.actorType === 'user' && presentLogin(actor.actorId) !== null
}

/** A signed-in person who names an employee as author of a command (`principal_type: agent`). */
export function isPersonAsEmployee(): boolean {
  const context = getDatabaseTenantContext()
  return Boolean(context?.login) && !context?.canonicalAgentOperation
}

/**
 * Does this actor decide as the owner of the project (of any project for `null`)? Throws when it is
 * a guest who works with the owner's data and may not decide for him.
 */
export async function decidesAsOwner(
  db: Kysely<Database>, tenantId: string, projectId: string | null, actor: RequestActorContext | undefined
): Promise<boolean> {
  if (!isPerson(actor)) return false
  const owner = await db.selectFrom('initiative')
    .innerJoin('user_profiles as profile', (join) => join
      .onRef('profile.id', '=', 'initiative.owner_user_profile_id')
      .onRef('profile.tenant_id', '=', 'initiative.tenant_id'))
    .select('initiative.id')
    .where('initiative.tenant_id', '=', tenantId)
    .where('initiative.order_rules', '=', true)
    .$if(projectId !== null, (query) => query.where('initiative.id', '=', projectId!))
    .where('profile.user_id', '=', actor.actorId).limit(1).executeTakeFirst()
  if (!owner) return false
  await guestAccessService.assertOwnDecision(actor.actorId, 'decide', db)
  return true
}

/**
 * Orders that may start come from the owner of the project (decision of 2026-12-24). What anybody
 * else brings into it is a proposal for his Eingang, whichever way it comes and wherever it is put.
 * It asks whose word it is, not who is signed in: what SARA writes down for the owner is his.
 * A Thema belongs to no project (`null`): there the owner of any project counts.
 */
export async function onlyProposes(
  db: Kysely<Database>, tenantId: string, projectId: string | null, author: { actorType: string; actorId: string }
): Promise<boolean> {
  if (author.actorType !== 'user') return true
  return await db.selectFrom('initiative')
    .innerJoin('user_profiles as profile', (join) => join
      .onRef('profile.id', '=', 'initiative.owner_user_profile_id')
      .onRef('profile.tenant_id', '=', 'initiative.tenant_id'))
    .select('initiative.id').where('initiative.tenant_id', '=', tenantId)
    .$if(projectId !== null, (query) => query.where('initiative.id', '=', projectId!))
    .$if(projectId === null, (query) => query.where('initiative.order_rules', '=', true))
    .where('profile.user_id', '=', author.actorId).executeTakeFirst() === undefined
}

/** `judging`: it lies with the employee who accepts it; everything else is the owner's. */
type OwnerWait = 'inbox' | 'question' | 'turn' | 'acceptance' | 'judging' | 'release' | 'closed'

interface OrderFacts {
  projectId: string | null
  assignedAgentId: string | null
  wait: OwnerWait | null
  /** Who judges it now: the named employee, while the order is in review. */
  judgeAgentId: string | null
  /** The employee named to accept; null = the owner of the project accepts. */
  acceptorAgentId: string | null
  /** What the order itself says about the release by the owner; null = nothing, its Thema decides. */
  ownReleaseRule: boolean | null
  /** Must the owner release what an employee accepts? */
  releaseRequired: boolean
}

async function readOrder(db: Kysely<Database>, tenantId: string, orderId: string): Promise<OrderFacts | null> {
  const { rows } = await sql<OrderFacts>`
    SELECT t.initiative_id AS "projectId", t.assigned_agent_id AS "assignedAgentId", judge.id AS "judgeAgentId", ${NAMED_ACCEPTOR} AS "acceptorAgentId",
      t.owner_release_required AS "ownReleaseRule", ${OWNER_RELEASE_REQUIRED} AS "releaseRequired",
      CASE
        WHEN t.outcome = 'accepted' AND t.owner_release = 'pending' THEN 'release'
        WHEN t.outcome IS NOT NULL THEN 'closed'
        WHEN t.review_state = 'not_reviewed' THEN 'inbox'
        WHEN EXISTS (SELECT 1 FROM task_tag tt JOIN tag g ON g.id = tt.tag_id AND g.tenant_id = tt.tenant_id
          WHERE tt.tenant_id = t.tenant_id AND tt.task_id = t.id AND g.name = ${WORK_QUESTION_TAG}) THEN 'question'
        WHEN t.status = 'review' THEN CASE WHEN judge.id IS NULL THEN 'acceptance' ELSE 'judging' END
        -- Waiting for him until he has said something since.
        WHEN t.waiting_for_object_type = 'user_profile' AND t.waiting_for_object_id = i.owner_user_profile_id
          AND NOT EXISTS (SELECT 1 FROM task_comment c WHERE c.tenant_id = t.tenant_id AND c.task_id = t.id
            AND c.deleted_at IS NULL AND c.author_user_profile_id = i.owner_user_profile_id
            AND c.created_at >= t.waiting_since) THEN 'turn'
      END AS wait
    FROM task t
    LEFT JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
    CROSS JOIN LATERAL (SELECT CASE WHEN t.status = 'review' THEN ${NAMED_ACCEPTOR} END AS id OFFSET 0) judge
    WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${orderId}::uuid AND t.order_no IS NOT NULL
  `.execute(db)
  return rows[0] ?? null
}

/** What only the owner sets at an order: who accepts it, and whether he still releases it afterwards. */
export type OwnersChoice = Pick<OrderFacts, 'acceptorAgentId' | 'projectId' | 'ownReleaseRule' | 'releaseRequired'>
/** Before anything is said: the owner accepts, and he releases. */
export const OWNERS_DEFAULT = { acceptorAgentId: null, ownReleaseRule: null, releaseRequired: true } as const
export async function ownersChoiceOf(db: Kysely<Database>, tenantId: string, orderId: string): Promise<OwnersChoice | null> {
  return readOrder(db, tenantId, orderId)
}

/** An order that waits for the owner's answer stays exactly there, and its question becomes longer. */
export function asksMore(
  before: { waiting_reason: string | null; waiting_for_object_id: string | null },
  input: UpdateTaskInput
): boolean {
  const { status: _status, statusId: _statusId, tagIds: _tagIds, waitingReason, order, ...rest } = input
  return before.waiting_reason !== null && waitingReason?.startsWith(before.waiting_reason) === true
    && Object.values(rest).every((value) => value === undefined)
    && Object.entries(order ?? {}).every(([field, value]) => value === undefined
      || (field === 'waitingFor' && order!.waitingFor?.id === before.waiting_for_object_id))
}

/** Does this new set of tags take the question to the owner off the order? */
export async function dropsQuestion(db: Kysely<Database>, tenantId: string, orderId: string, tagIds: readonly string[]): Promise<boolean> {
  const question = await db.selectFrom('task_tag')
    .innerJoin('tag', (join) => join.onRef('tag.id', '=', 'task_tag.tag_id').onRef('tag.tenant_id', '=', 'task_tag.tenant_id'))
    .select('tag.id').where('task_tag.tenant_id', '=', tenantId).where('task_tag.task_id', '=', orderId)
    .where('tag.name', '=', WORK_QUESTION_TAG).execute()
  return question.some((tag) => !tagIds.includes(tag.id))
}

/** Renaming or deleting the question tag would take every open question off his list at once. */
export async function assertQuestionTagKept(
  db: Kysely<Database>, tenantId: string, tagId: string, actor: RequestActorContext | undefined
): Promise<void> {
  const tag = await db.selectFrom('tag').select('name').where('tenant_id', '=', tenantId).where('id', '=', tagId).executeTakeFirst()
  if (tag?.name !== WORK_QUESTION_TAG || await decidesAsOwner(db, tenantId, null, actor)) return
  throw new WorkError('Only the owner of a project changes the tag of his open questions.', 'WORK_OWNER_ONLY', 403)
}

const waitsForOwner = () => new WorkError(
  'This order waits for a decision of its owner. Leave it as it is; you can write a comment and recommend what to decide.',
  'WORK_WAITS_FOR_OWNER', 403
)

const waitsForVerdict = () => new WorkError(
  'This order waits for the verdict of the employee who accepts it. Leave it as it is; you can write a comment.',
  'WORK_WAITS_FOR_ACCEPTANCE', 403
)

const commentsOnly = (what = 'an order that may start') => new WorkError(
  `Only the owner of the project and the employees change ${what}. You can write a comment.`, 'WORK_COMMENTS_ONLY', 403
)

/** The person in whose chat this employee is working right now; null outside a chat turn. */
function chatOf(agentId: string): string | null {
  const operation = getDatabaseTenantContext()?.canonicalAgentOperation
  return operation?.turnId && operation.agentId === agentId ? operation.userId : null
}

/**
 * The member who does not own the project and whose word this is; null when it is nobody like that.
 * Also when he speaks through somebody: SARA in his chat, an employee named as author of his command,
 * or a guest who works with his data. In a chat turn it counts whose chat it is, also on an order of
 * the employee himself. Outside of one, an employee on his own order speaks for himself, and so does
 * one who comes with his own key.
 */
async function otherMember(
  db: Kysely<Database>, tenantId: string, order: Pick<OrderFacts, 'projectId' | 'assignedAgentId' | 'judgeAgentId'>, actor: RequestActorContext | undefined
): Promise<string | null> {
  if (!actor || actor.actorType === 'system') return null
  let userId: string | null | undefined = actor.actorId
  if (actor.actorType === 'ai_employee') {
    userId = isPersonAsEmployee() ? getDatabaseTenantContext()?.login?.userId
      // Whose chat it is says the running turn itself, also where a tool names nobody.
      : chatOf(actor.actorId)
        ?? (actor.actorId === order.assignedAgentId || actor.actorId === order.judgeAgentId ? null : actor.principalUserId)
  }
  if (!userId) return null
  const guest = actingGuest(userId)
  if (guest?.agentId && guest.accountId === userId) return null
  return await onlyProposes(db, tenantId, order.projectId, { actorType: 'user', actorId: userId }) ? userId : null
}

/**
 * Under whose name a comment of an employee is stored. What he writes into an order for a member who
 * does not own the project is that member's comment, so whoever builds it reads it as his, too.
 */
export async function commentAuthor(
  db: Kysely<Database>, tenantId: string, taskId: string, agentId: string
): Promise<{ author_agent_id: string | null; author_user_profile_id: string | null }> {
  const himself = { author_agent_id: agentId, author_user_profile_id: null }
  const context = getDatabaseTenantContext()
  const operation = context?.canonicalAgentOperation
  if (!operation && !context?.login) return himself
  const order = await readOrder(db, tenantId, taskId)
  const userId = order && await otherMember(db, tenantId, order, {
    traceId: '', source: 'comment', actorType: 'ai_employee', actorId: agentId, principalUserId: operation?.agentId === agentId ? operation.userId : null,
  })
  if (!userId) return himself
  const { id } = await db.selectFrom('user_profiles').select('id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirstOrThrow()
  return { author_agent_id: null, author_user_profile_id: id }
}

/**
 * On an order that may start, runs or has ended, another member reads and comments: every word of it
 * can end up in a process on the server (decision of 2026-12-24). In the Eingang he may still correct
 * the wording, because nothing there begins before the owner has taken it over.
 */
export async function assertMemberMayChange(
  db: Kysely<Database>, tenantId: string, orderId: string, actor: RequestActorContext | undefined, change: OrderChange
): Promise<void> {
  const order = await readOrder(db, tenantId, orderId)
  if (order) await assertReadableHere(db, tenantId, orderId)
  if (!order || (order.wait === 'inbox' && change !== 'settles') || !await otherMember(db, tenantId, order, actor)) return
  // What lies with the owner keeps its own words: it also says why nothing happens now.
  throw change === 'settles' && order.wait && !['judging', 'closed'].includes(order.wait) ? waitsForOwner() : commentsOnly()
}

/**
 * Results and subtasks of an order belong to what is built, so the same members leave them alone.
 * `rewrites`: the author of a result whose content is replaced. Nobody does that under another name.
 */
export async function assertWorkMayChange(
  db: Kysely<Database>, tenantId: string, orderId: string, actor: RequestActorContext | undefined,
  rewrites?: { created_by_agent_id: string | null; created_by_user_profile_id: string | null }
): Promise<void> {
  await assertMemberMayChange(db, tenantId, orderId, actor, 'wording')
  if (!rewrites?.created_by_agent_id && !rewrites?.created_by_user_profile_id) return
  if (!await readOrder(db, tenantId, orderId)) return
  const author = actor && recordedAuthor(actor.actorType, actor.actorId)
  const his = author?.actorType === 'ai_employee' ? author.actorId === rewrites.created_by_agent_id
    : author?.actorType === 'user' && rewrites.created_by_user_profile_id !== null
      && await db.selectFrom('user_profiles').select('id').where('tenant_id', '=', tenantId)
        .where('id', '=', rewrites.created_by_user_profile_id).where('user_id', '=', author.actorId).executeTakeFirst() !== undefined
  if (!his) throw new WorkError('This result stands under the name of somebody else. Write a result of your own or a comment.', 'WORK_RESULT_OF_OTHER', 403)
}

/** A held order begins once it goes on, so only the owner of the project lets it. */
export async function assertMayLetGoOn(
  db: Kysely<Database>, tenantId: string, projectId: string | null, actor: RequestActorContext | undefined
): Promise<void> {
  if (await decidesAsOwner(db, tenantId, projectId, actor)) return
  throw new WorkError('Only the owner of the project lets a held order go on.', 'WORK_OWNER_ONLY', 403)
}

/**
 * After a change, in the same transaction: a release is the owner's. Nobody else makes an order ready
 * to begin that was not released, by calling it an incident, by its place or by a link to its
 * predecessor, or takes it out of "open" while it may not begin. Nor does anybody else reopen one that
 * has its result: that takes back what the owner has decided. `before`: the same orders before the
 * change; one that is missing there has just come into the project.
 */
export async function assertReleaseKept(
  db: Kysely<Database>, tenantId: string, orderIds: readonly string[], actor: RequestActorContext | undefined, before: readonly StartFacts[]
): Promise<void> {
  for (const after of await startFacts(db, tenantId, orderIds)) {
    const was = before.find(({ id }) => id === after.id) ?? { released: false, free: true, begun: false, closed: false, held: false }
    const reopens = was.closed && !after.closed
    if (reopens && !await decidesAsOwner(db, tenantId, after.projectId, actor)) {
      throw new WorkError('Only the owner of the project reopens an order that has its result. You can write a comment and recommend it.', 'WORK_OWNER_ONLY', 403)
    }
    if (reopens || was.begun || !(after.guarded || after.held)) continue
    // A held one waits for his word whatever its place says, and stays among what waits for him.
    const lets = after.held ? after.begun : (after.released && (!was.released || (after.free && !was.free))) || (after.begun && !(after.released && after.free))
    if (!lets || await decidesAsOwner(db, tenantId, after.projectId, actor)) continue
    throw new WorkError('This would let an order begin that its owner has not released. Leave that to him; you can write a comment and recommend it.', 'WORK_OWNER_ONLY', 403)
  }
}

/** The same around a change that is one step. */
export async function keepingRelease<T>(
  db: Kysely<Database>, tenantId: string, orderIds: readonly string[], actor: RequestActorContext | undefined, change: () => Promise<T>
): Promise<T> {
  const before = await startFacts(db, tenantId, orderIds)
  const result = await change()
  await assertReleaseKept(db, tenantId, orderIds, actor, before)
  return result
}

/**
 * The name of a project with order rules and of its board, and whether they are there at all, is the
 * owner's alone (decision of 2026-12-25): not of other members, not of employees. Other projects and boards stay free.
 */
export async function assertOwnsProject(
  db: Kysely<Database>, tenantId: string, projectId: string | null, actor: RequestActorContext | undefined
): Promise<void> {
  if (!projectId) return
  const project = await db.selectFrom('initiative').select('order_rules')
    .where('tenant_id', '=', tenantId).where('id', '=', projectId).executeTakeFirst()
  if (!project?.order_rules || await decidesAsOwner(db, tenantId, projectId, actor)) return
  throw new WorkError('Only the owner of this project renames, archives or restores it and its board.', 'WORK_OWNER_ONLY', 403)
}

/**
 * Themen, their places, Stand and rules, and the Meilensteine of a project with order rules: whoever
 * builds or accepts below them reads them as given. So another member reads them and comments on the
 * orders, as `assertMemberMayChange` has it for the orders. `projectId` null: a Thema.
 */
export async function assertMemberMayShape(
  db: Kysely<Database>, tenantId: string, projectId: string | null, actor: RequestActorContext | undefined
): Promise<void> {
  if (await otherMember(db, tenantId, { projectId, assignedAgentId: null, judgeAgentId: null }, actor)) {
    throw commentsOnly('Themen, Meilensteine and their rules')
  }
}

/** `settles`: state, place, result, question or deletion. `wording`: what it says. `adds`: evidence of a check, or a further question. */
export type OrderChange = 'settles' | 'wording' | 'adds'

/**
 * Refuses a change to an order that is the owner's to make. For another member of the workspace
 * `assertMemberMayChange` has the last word. An employee who has asked something may ask more and goes on
 * collecting evidence meanwhile; once the order lies with the owner for acceptance, he judges what is there.
 * While a named employee judges it, no other employee moves, rewrites or deletes it; evidence may still come.
 */
export async function assertOrderMayChange(
  db: Kysely<Database>, tenantId: string, orderId: string, actor: RequestActorContext | undefined, change: OrderChange
): Promise<void> {
  if (actor?.actorType === 'ai_employee' && actor.source === WORK_IMPORT_SOURCE) return
  await assertMemberMayChange(db, tenantId, orderId, actor, change)
  const employeeId = actor?.actorType === 'ai_employee' ? actor.actorId : null
  const person = isPerson(actor)
  if (person && change !== 'settles') return
  const order = await readOrder(db, tenantId, orderId)
  if (!order?.wait || (person && order.wait === 'closed')) return
  if (change === 'adds' && ['question', 'turn', 'judging'].includes(order.wait)) return
  if (order.wait === 'judging' && (person || employeeId === order.judgeAgentId)) return
  if (await decidesAsOwner(db, tenantId, order.projectId, actor)) return
  throw order.wait === 'judging' ? waitsForVerdict() : waitsForOwner()
}

/**
 * After the write, in the same transaction: nobody but the owner hands his acceptance to somebody
 * else, whether by naming an employee or by moving the order to a Thema that has one. An employee
 * does not pass on a named acceptance either. The order stays in its project. The same holds for
 * the release by the owner: nobody else says that it is not needed, also not through another Thema.
 */
export async function assertOwnersChoiceKept(
  db: Kysely<Database>, tenantId: string, orderId: string, actor: RequestActorContext | undefined, before: OwnersChoice
): Promise<void> {
  const after = await readOrder(db, tenantId, orderId)
  const person = isPerson(actor)
  const passedOn = after !== null && after.acceptorAgentId !== null && after.acceptorAgentId !== before.acceptorAgentId
    && (!person || before.acceptorAgentId === null)
  // Outside its project it has neither number nor result nor these rules.
  const left = before.projectId !== (after?.projectId ?? null)
  const waived = after !== null && (after.ownReleaseRule !== before.ownReleaseRule || (before.releaseRequired && !after.releaseRequired))
  if (!passedOn && !left && !waived) return
  if (await decidesAsOwner(db, tenantId, before.projectId, actor)) return
  throw new WorkError('Only the owner of the project decides who accepts an order, whether he releases it and where it belongs.', 'WORK_OWNER_ONLY', 403)
}
