import { tenantSelect, type TenantScope } from '../base'

/** Read the run fence for the tenant's exact chat thread. */
export function getThreadLastAgentRun(scope: TenantScope, threadId: string) {
  return tenantSelect(scope, 'chat_threads').select('last_agent_run_id')
    .where('id', '=', threadId).executeTakeFirst()
}

/** Check the lifecycle of the exact owner-bound thread. */
export function getOwnerThreadArchiveState(scope: TenantScope, input: { threadId: string; ownerUserId: string }) {
  return tenantSelect(scope, 'chat_threads').select('is_archived')
    .where('id', '=', input.threadId).where('owner_user_id', '=', input.ownerUserId).executeTakeFirst()
}

/** Detect a foreground turn while the caller holds the admission mutex. */
export function findForegroundTurn(scope: TenantScope, threadId: string) {
  return tenantSelect(scope, 'chat_turn').select('id').where('thread_id', '=', threadId)
    .where('status', 'in', ['queued', 'dispatching', 'running']).executeTakeFirst()
}

/** Detect a committed reply before interrupting its stream. */
export function findCommittedReply(scope: TenantScope, turnId: string) {
  return tenantSelect(scope, 'chat_turn').select('id').where('id', '=', turnId)
    .where('status', '=', 'completed').where('final_message_id', 'is not', null).executeTakeFirst()
}

/** Resolve the requester bound to the recovering session and active run. */
export function getRunTurnRequester(scope: TenantScope, input: { sessionId: string; runId: string }) {
  return tenantSelect(scope, 'chat_turn').select('requested_by_user_id')
    .where('agent_session_id', '=', input.sessionId).where('active_run_id', '=', input.runId).executeTakeFirst()
}

/** Read the turn fence used to validate a pinned final draft. */
export function getPinnedDraftTurn(scope: TenantScope, turnId: string) {
  return tenantSelect(scope, 'chat_turn').select(['id', 'tenant_id', 'thread_id', 'user_message_id',
    'requested_by_user_id', 'agent_id', 'agent_session_id', 'active_run_id', 'status', 'final_message_id'])
    .where('id', '=', turnId).executeTakeFirst()
}

/** Resolve the source turn for a stopped request. */
export function getSourceTurnForMessage(scope: TenantScope, input: { threadId: string; messageId: string }) {
  return tenantSelect(scope, 'chat_turn').select('id').where('thread_id', '=', input.threadId)
    .where('user_message_id', '=', input.messageId).executeTakeFirst()
}

/** Lock the turn before a background handoff, using the caller's transaction. */
export function lockHandoffTurn(scope: TenantScope, input: { threadId: string; turnId: string }) {
  return tenantSelect(scope, 'chat_turn')
    .select(['final_message_id', 'status', 'cancel_requested_at', 'agent_session_id', 'active_run_id'])
    .where('thread_id', '=', input.threadId).where('id', '=', input.turnId).forNoKeyUpdate().executeTakeFirst()
}

export function getChatTurn(scope: TenantScope, turnId: string) {
  return tenantSelect(scope, 'chat_turn').selectAll().where('id', '=', turnId).executeTakeFirst()
}

export function getChatTurnByMessage(scope: TenantScope, input: { threadId: string; messageId: string }) {
  return tenantSelect(scope, 'chat_turn').selectAll().where('thread_id', '=', input.threadId)
    .where('user_message_id', '=', input.messageId).executeTakeFirst()
}

export function getChatTurnByRun(scope: TenantScope, runId: string) {
  return tenantSelect(scope, 'chat_turn').selectAll().where('active_run_id', '=', runId).executeTakeFirst()
}

/** Resolve the exact owner-bound turn whose wake can label a reply. */
export function getProactiveReplySource(scope: TenantScope, input: {
  threadId: string; turnId: string; userId: string
}) {
  return tenantSelect(scope, 'chat_turn').select('user_message_id')
    .where('thread_id', '=', input.threadId).where('id', '=', input.turnId)
    .where('requested_by_user_id', '=', input.userId).executeTakeFirst()
}

/** Resolve the admitted source without relaxing its owner, agent or session fence. */
export function getProactiveAdmissionSource(scope: TenantScope, input: {
  threadId: string; sessionId: string; agentId: string; userId: string
  turnId?: string | null; sourceMessageId?: string | null
}) {
  let query = tenantSelect(scope, 'chat_turn').select('id')
    .where('thread_id', '=', input.threadId).where('agent_session_id', '=', input.sessionId)
    .where('agent_id', '=', input.agentId).where('requested_by_user_id', '=', input.userId)
  if (input.turnId) query = query.where('id', '=', input.turnId)
  else if (input.sourceMessageId) query = query.where('user_message_id', '=', input.sourceMessageId)
  else throw new Error('PROACTIVE_ADMISSION_SOURCE_REQUIRED')
  return query.executeTakeFirst()
}
