/**
 * The agent-runtime side effect of posting a task comment, made best-effort and disclosed.
 *
 * A comment is durable before the runtime is ever told about it: `CoreEngine` has already committed
 * the row when the P09 ingress facade runs. That ordering is deliberate, but until this module
 * existed it was also invisible — `CommandInbox.receiveRedirectCurrentRunCommand` opens with an
 * unconditional `assertAgentRuntimeDurabilityAvailable` fence, and `AGENT_RUNTIME_DURABILITY_ENABLED`
 * is set in no environment, so *every* non-empty comment threw
 * `Agent runtime durability is unavailable: activation_disabled` out of the route and answered 500
 * while the comment sat stored in the database. The drawer showed the failure line and the comment
 * at the same time, which is the one outcome a comment box is not allowed to produce.
 *
 * So the fence is caught here and nowhere else. Only the fence: an `AgentRuntimeSchemaUnavailableError`
 * is a statement about the environment's schema activation, and it is the single error class on this
 * path that says the comment itself is fine. A validation error, a constraint violation, a lost
 * connection — anything else — still leaves through the route's own error handling, because
 * swallowing those would turn a lost comment into a silent success, which is worse than the 500 this
 * replaces.
 *
 * The refusal is disclosed rather than hidden. The route returns the created comment together with
 * `runtime_notification`, so the caller can say plainly that the comment is saved and the agent was
 * not told, and it is logged with `AGENT_RUNTIME_DURABILITY_REFUSED` — the token
 * `schemaReadiness.ts` reserves for exactly these fenced paths — so `grep` over a process log finds
 * every skipped notification without the reader having to already suspect a schema gate exists.
 */

import {
  AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN,
  AgentRuntimeSchemaUnavailableError,
  type AgentRuntimeSchemaReadinessReason,
} from '../ai-employees/canonical/runtime/schemaReadiness'

/**
 * What the endpoint tells the caller about the agent-runtime notification it attempted.
 *
 * Always present, in both outcomes. An absent field would make "delivered" and "this build predates
 * the disclosure" the same wire shape, and a receiver cannot render a difference it cannot see.
 */
export interface TaskCommentRuntimeNotification {
  /** True when the runtime ingress accepted the comment; false when its durability fence refused. */
  delivered: boolean
  /**
   * The readiness reason behind a refusal (`activation_disabled`, …); `null` when delivered.
   *
   * `unavailable` is the honest answer for the structural-match case below, where the thrown value
   * carries the fence's code but not a readiness census this process can read. It names what is
   * known rather than guessing one of the four specific reasons.
   */
  reason: AgentRuntimeSchemaReadinessReason | 'unavailable' | null
}

const DELIVERED: TaskCommentRuntimeNotification = Object.freeze({ delivered: true, reason: null })

/**
 * Narrows the one catchable error class.
 *
 * `instanceof` is the primary test; the `code` check behind it survives the case where the route and
 * the throwing module were loaded through two different module instances (a test registry, a bundle
 * boundary), where `instanceof` silently answers false and the fix would otherwise regress into a
 * 500. The code is a fixed literal on the class and appears on no other error in this repository.
 */
export function isAgentRuntimeDurabilityRefusal(
  error: unknown
): error is AgentRuntimeSchemaUnavailableError {
  if (error instanceof AgentRuntimeSchemaUnavailableError) return true
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE'
  )
}

/**
 * Runs the runtime notification for a stored comment and reports whether it landed.
 *
 * Resolves in both outcomes. It rejects only by re-throwing an error that is not the durability
 * fence, which the route then handles exactly as it did before this module existed.
 */
export async function deliverTaskCommentRuntimeNotification(params: {
  taskId: string
  commentId: string
  notify: () => Promise<void>
  log: { warn: (context: Record<string, unknown>, message: string) => void }
}): Promise<TaskCommentRuntimeNotification> {
  try {
    await params.notify()
    return DELIVERED
  } catch (error) {
    if (!isAgentRuntimeDurabilityRefusal(error)) throw error

    params.log.warn(
      {
        token: AGENT_RUNTIME_DURABILITY_REFUSED_TOKEN,
        taskId: params.taskId,
        commentId: params.commentId,
        path: error.path,
        reason: error.readiness?.reason ?? 'unavailable',
        missingRequirements: error.readiness?.missingRequirements ?? [],
      },
      'Task comment stored; agent runtime was not notified because durability is unavailable'
    )

    return { delivered: false, reason: error.readiness?.reason ?? 'unavailable' }
  }
}
