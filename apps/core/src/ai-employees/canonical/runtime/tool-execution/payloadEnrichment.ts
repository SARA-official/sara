import { normalizeChatFocus } from '../../../../services/chat/ChatTurnFocus'

/**
 * Slice L3 — the one copy of the tool-call execution-payload contract.
 *
 * Until this module existed, `executeCanonicalAgentLoop` carried two hand-synced copies of the
 * same enrichment sequence 661 lines apart, both called `executionPayload`: one inside the batch
 * closure `executeBatchToolCall`, one in the single-call body. Doc
 * `05-CURRENT-AGENT-FILE-MAP-AND-LOOP-REFACTOR.md` §3.5 dispositions that pair `UNIFY`.
 *
 * The functions here are pure so that both dispatch paths can share them without inheriting the
 * loop's closure state. OCC injection itself stays in loop.ts (it needs `db`) and was never
 * duplicated — it is one shared function already, pinned by
 * `occInjection.characterization.test.ts`.
 */

/**
 * The visible chat reply is written by `chat_message_create`, and a wakeup produces at most one of
 * them. See `duplicateVisibleReply.test.ts` for the runtime proof and the PR for the derivation
 * (`00-CANONICAL-MASTER.md` §10.9 "genau ein Response Owner … antwortet dem User" and §10.11
 * "Restart, Replay und doppelte Delivery erzeugen keinen doppelten Business Effect").
 *
 * This is not a semantic gate and does not touch model output (invariant I3 / CHAT-009): it is a
 * structural duplicate-effect refusal keyed on tool name and a count, returned to the model as a
 * typed tool error so the model keeps the decision about what to do next (invariant I6).
 */
export const DUPLICATE_VISIBLE_CHAT_REPLY_ERROR_CODE = 'DUPLICATE_CHAT_MESSAGE_CREATE'

export const DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT =
  'VALIDATION_ERROR: chat_message_create was already executed for this chat wakeup. Do not create duplicate chat messages. Stop your turn now unless a non-chat tool is still required.'

export const DUPLICATE_VISIBLE_CHAT_REPLY_DIAGNOSTIC =
  'You already sent the visible chat response for this wakeup. Do not call chat_message_create again. Stop now unless a non-chat tool is still required.'

/**
 * Decides whether a `chat_message_create` call must be refused before dispatch.
 *
 * Two ways a wakeup can reach a second visible reply, and both are covered here because the two
 * dispatch paths can each only see one of them:
 *
 *  - `chatMessagesCreated > 0` — an earlier iteration already wrote the visible reply. The
 *    single-call path has always checked this.
 *  - `isFirstVisibleReplyInDispatchGroup === false` — the *same* batch carries more than one
 *    `chat_message_create`. `chatMessagesCreated` cannot see this: the batch dispatches (for chat,
 *    in parallel) and only increments the counter afterwards in the settlement loop, so every call
 *    in the batch observes the pre-batch value.
 */
export function resolveDuplicateVisibleChatReplyRefusal(params: {
  sourceType: 'chat' | 'task' | 'chore' | 'research'
  toolName: string
  chatMessagesCreated: number
  /**
   * `true` for a single-call dispatch and for the first `chat_message_create` in a batch; `false`
   * for any later `chat_message_create` in the same batch.
   */
  isFirstVisibleReplyInDispatchGroup: boolean
}): string | null {
  if (params.sourceType !== 'chat') return null
  if (params.toolName !== 'chat_message_create') return null
  if (params.chatMessagesCreated > 0) return DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT
  if (!params.isFirstVisibleReplyInDispatchGroup) return DUPLICATE_VISIBLE_CHAT_REPLY_TOOL_RESULT
  return null
}

/**
 * Server-owned arguments for the visible chat reply (invariant I8: strip and inject are one paired
 * mechanism and the server value wins).
 *
 * Every routing id here is unconditionally the server's. Two of them used not to be, and both were
 * reachable defects measured on the shared database 2026-08-31:
 *
 *  - `reply_to_user_message_ids` used to be `modelSupplied ?? pending`, i.e. a non-empty
 *    model-supplied array won outright. Of the 45 distinct ids the model supplied since
 *    2026-08-01, 31 were not chat messages at all and 3 more were not user messages. That value is
 *    carried into `chat_threads.last_processed_user_message_id` and into the
 *    `agent_session_pending_event` drain (`executePlan.ts`), so an invented id could point a
 *    thread at a message that does not exist and mark a genuine unanswered user message processed.
 *  - `chat_turn_id` used to be injected only when the server had one, so on a null-turn wakeup
 *    (22 of 207 chat runs over 11 days) the model's copied value survived and flipped
 *    `executePlan.ts`'s `usesCanonicalTurnFinalizer` branch onto a turn the runtime is not running.
 *
 * `chat_turn_id` is now written as an explicit `null` rather than left absent on the null-turn
 * path. `executePlan.ts` reads it as `Boolean(action.payload.chat_turn_id)`, so absent and null
 * select the same branch; the explicit null is what makes the field's ownership legible at the
 * write instead of inferred from a missing key.
 *
 * The model no longer sees any of these fields — `chatMessageCreateSchema` is `.strict()` and
 * carries only `content`, `reasoning_content`, `used_snippets` and `sources`. This function is the
 * inject half of that pair, and it stays defensive on purpose: a payload that somehow arrives
 * carrying a routing id still loses to the server here rather than at a later gate.
 */
/** Model-supplied routing is never authority, including aliases that cannot resolve.
 * Discard only the fields this module injects from the current Chat host below. */
export function omitModelChatMessageRouting(payload: Record<string, unknown>): Record<string, unknown> {
  const result = { ...payload }
  for (const key of ['thread_id', 'reply_to_user_message_ids', 'agent_session_id', 'agent_session_run_id', 'chat_turn_id']) {
    delete result[key]
  }
  delete result.source_omissions
  delete result.source_omission_names
  return result
}

export function enrichChatMessageCreatePayload(params: {
  payload: Record<string, unknown>
  hiddenFields: Record<string, unknown>
  pendingUserMessageIds: string[]
  agentSessionId: string
  agentSessionRunId: string
  chatTurnId?: string | null
  /**
   * Thinking collected from the provider stream in this run. It fills `reasoning_content` only
   * when the model left that field empty, so a model-authored value always stays untouched.
   */
  reasoningText?: string | null
}): Record<string, unknown> {
  const modelReasoning = params.payload.reasoning_content
  const collectedReasoning = typeof params.reasoningText === 'string' ? params.reasoningText.trim() : ''
  const reasoningContent = typeof modelReasoning === 'string' && modelReasoning.trim()
    ? modelReasoning
    : collectedReasoning
      ? params.reasoningText
      : modelReasoning ?? null
  return {
    ...params.payload,
    ...params.hiddenFields,
    ...(params.payload.focus !== undefined ? { focus: normalizeChatFocus(params.payload.focus) } : {}),
    reasoning_content: reasoningContent,
    reply_to_user_message_ids: params.pendingUserMessageIds,
    agent_session_id: params.agentSessionId,
    agent_session_run_id: params.agentSessionRunId,
    chat_turn_id: params.chatTurnId ?? null,
  }
}

/** Server-owned arguments for `evidence_report_create`, same contract as above. */
export function enrichWorkspaceEvidenceReportPayload(params: {
  payload: Record<string, unknown>
  hiddenFields: Record<string, unknown>
  agentSessionId: string
  agentSessionRunId: string
}): Record<string, unknown> {
  return {
    ...params.payload,
    ...(typeof params.hiddenFields.thread_id === 'string'
      ? { thread_id: params.hiddenFields.thread_id }
      : {}),
    ...(typeof params.hiddenFields.task_id === 'string'
      ? { task_id: params.hiddenFields.task_id }
      : {}),
    ...(typeof params.hiddenFields.expected_task_updated_at === 'string'
      ? { expected_task_updated_at: params.hiddenFields.expected_task_updated_at }
      : {}),
    agent_session_id: params.agentSessionId,
    agent_session_run_id: params.agentSessionRunId,
  }
}

/**
 * Reads `pending_user_message_ids` off a source context bundle without asserting its shape.
 * Deliberately does not filter non-string entries — that is what both call sites did before this
 * module existed, and L3 is behaviour-preserving except for the duplicate-reply decision above.
 */
export function readPendingUserMessageIds(context: unknown): string[] {
  const value = (context as { pending_user_message_ids?: unknown } | null)?.pending_user_message_ids
  return Array.isArray(value) ? (value as string[]) : []
}
