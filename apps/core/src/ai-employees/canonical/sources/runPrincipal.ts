import type { CanonicalAgentCurrentInteractionRow } from './task/context'

/**
 * The human a canonical run acts for, spelled both ways it is stored.
 *
 * `authUserId` is the only value that may become the executor's acting user (`input.userId`,
 * Tool Broker `requestedBy`, CoreEngine `requested_by_user_id` / `owner_id`): every owner column
 * it is compared against — `email_message.user_id`, `integration_account.user_id`,
 * `calendar_event.user_id`, `tool_broker_run.requested_by` (FK `auth.users`) — holds an auth id.
 * `profileId` is `user_profiles.id`, for the few boundaries that genuinely want a profile (task
 * creator / assignee columns); it is never an acting user.
 */
export interface CanonicalAgentRunPrincipal {
  authUserId: string
  profileId: string | null
}

type PrincipalProfileRow = Pick<CanonicalAgentCurrentInteractionRow, 'id' | 'user_id'>

/**
 * The one principal rule for canonical runs.
 *
 * - A requester (`chat_turn.requested_by_user_id`, the manual-run route's `request.user.id`) is an
 *   auth id and is the principal. `requesterProfile` — the tenant `user_profiles` row loaded for
 *   it — only normalizes a requester visibly spelled as a profile id (it equals the row's `id`
 *   while the row's `user_id` differs) to the row's auth id.
 * - Without a requester, only the task loader may pass a proven human Task creator as
 *   `humanCreatorProfile`; it acts through that row's auth `user_id`. The loader may retain this
 *   Task authority on a technical wake with no single human trigger, but an explicit different
 *   human trigger, assignee-only task, parent-task requester and agent creator do not establish it.
 *   A chore's or research dispatch's assignee is not the person it acts for either.
 * - Otherwise there is no principal (`null`), so owner-scoped tools fail closed instead of
 *   matching a profile id against an auth-id column.
 */
export function resolveCanonicalAgentRunPrincipal(input: {
  requestedByUserId?: string | null
  requesterProfile?: PrincipalProfileRow | null
  humanCreatorProfile?: PrincipalProfileRow | null
}): CanonicalAgentRunPrincipal | null {
  const requestedByUserId = nonEmpty(input.requestedByUserId)
  if (requestedByUserId) {
    const profileId = nonEmpty(input.requesterProfile?.id)
    const profileAuthUserId = nonEmpty(input.requesterProfile?.user_id)
    if (profileAuthUserId && profileId === requestedByUserId) {
      return { authUserId: profileAuthUserId, profileId }
    }
    return {
      authUserId: requestedByUserId,
      profileId: profileAuthUserId === requestedByUserId ? profileId : null,
    }
  }

  const creatorAuthUserId = nonEmpty(input.humanCreatorProfile?.user_id)
  if (!creatorAuthUserId) return null
  return { authUserId: creatorAuthUserId, profileId: nonEmpty(input.humanCreatorProfile?.id) }
}

/**
 * The acting user of a loop run. A context loader that owns a principal rule declares it as
 * `context.principal` (the task loader does); any other context contributes only the requester,
 * so a `currentInteraction` loaded for display can never become the acting user by itself.
 */
export function resolveCanonicalAgentLoopPrincipal(input: {
  requestedByUserId?: string | null
  context: {
    principal?: CanonicalAgentRunPrincipal | null
    principalRefusal?: string | null
    currentInteraction?: PrincipalProfileRow | null
  } | null
}): CanonicalAgentRunPrincipal | null {
  // A task can still identify its creator or requester for attribution after another
  // member has contributed. Neither that identity nor the original request grants reads.
  if (input.context?.principalRefusal) return null
  if (input.context && input.context.principal !== undefined) return input.context.principal
  return resolveCanonicalAgentRunPrincipal({
    requestedByUserId: input.requestedByUserId,
    requesterProfile: input.context?.currentInteraction ?? null,
  })
}

/** A scheduled Task model call belongs to this employee run, never to the Task's human creator. */
export function headlessTaskProviderAttribution(input: {
  sourceType: string
  source: string
  agentId: string
  taskId: string
  runId: string
}): { service_principal: string; logical_request_id: string } | null {
  if (input.sourceType !== 'task' || input.source !== 'heartbeat') return null
  return {
    service_principal: `agent:${input.agentId}`,
    logical_request_id: `task:${input.taskId}:run:${input.runId}`,
  }
}

function nonEmpty(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/**
 * Who started a task run, as far as the server recorded it. A task may act for its owner only on a
 * run its owner started (decided 2026-09-25), so the owner fallback needs this actor.
 * `triggerActorUserId` is tri-state:
 *
 * - a string: the heartbeat dispatcher recorded the one human who woke the task (never model
 *   input);
 * - `null`: the dispatcher recorded that no single human did (agent/system change, several humans,
 *   an unresolvable author) — final, nothing else is consulted;
 * - `undefined`: nothing was recorded (a due-session resume, a scheduled recheck, a timer). Only
 *   then does the reply that resumed the session count: the latest resolved ask whose reply
 *   (`resume_payload.replied_by_user_id`, the authenticated commenter) arrived after the last
 *   finished run — and only if no other human wrote into the task after that reply.
 *
 * Anything else resolves to `null`: this helper identifies a human trigger only. A task context
 * may independently retain its proven Task creator as principal on a technical wake.
 */
export function resolveTaskRunTriggerActor(input: {
  triggerActorUserId?: string | null
  sessionRuns: ReadonlyArray<{ finished_at: Date | null }>
  sessionAsks: ReadonlyArray<{ status: string; resolved_at: Date | null; resume_payload: unknown }>
  /** Humans who wrote into the task (`taskHumanAuthors.ts`), to rule out content after the reply. */
  humanAuthors?: ReadonlyArray<{ userId: string | null; at: Date | null }>
}): string | null {
  if (input.triggerActorUserId !== undefined) return nonEmpty(input.triggerActorUserId)

  const lastFinishedAt = input.sessionRuns.reduce<number>(
    (latest, run) => (run.finished_at ? Math.max(latest, run.finished_at.getTime()) : latest),
    Number.NEGATIVE_INFINITY
  )
  const reply = input.sessionAsks
    .filter((ask) => ask.status === 'resolved' && ask.resolved_at)
    .sort((left, right) => right.resolved_at!.getTime() - left.resolved_at!.getTime())[0]
  if (!reply || reply.resolved_at!.getTime() <= lastFinishedAt) return null
  const payload =
    reply.resume_payload && typeof reply.resume_payload === 'object'
      ? (reply.resume_payload as Record<string, unknown>)
      : {}
  const replier =
    typeof payload.replied_by_user_id === 'string' ? nonEmpty(payload.replied_by_user_id) : null
  if (!replier) return null
  const repliedAt = reply.resolved_at!.getTime()
  const otherHumanAfterReply = (input.humanAuthors ?? []).some(
    (author) => author.userId !== replier && (author.at === null || author.at.getTime() > repliedAt)
  )
  return otherHumanAfterReply ? null : replier
}

/** K4: no owner-scoped Task read may substitute an employee/profile id for a human. */
export const TASK_READ_PRINCIPAL_REQUIRED_MESSAGE =
  'Diese Aufgabe hat keinen Auftraggeber; ich lese deshalb keine persönlichen Daten.'

export function taskReadPrincipalRefusal(input: {
  readSurface?: 'chat' | 'task'
  userId?: string | null
  toolName: string
}): string | null {
  if (input.readSurface !== 'task' || input.userId) return null
  return ['workspace_read', 'connected_system_read', 'connected_result_read', 'connected_record_find', 'item_open_questions_read']
    .includes(input.toolName) ? TASK_READ_PRINCIPAL_REQUIRED_MESSAGE : null
}
