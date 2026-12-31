// Admit one routed chat job. The source message owns attribution and the turn owns dispatch.
import { randomUUID } from 'node:crypto'
import type { NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import { getDatabase } from '../../../config/database'
import {
  loopLifecycleInsertRun, loopLifecycleReadRoutedChatSession, loopLifecycleReadRunMessageProvenance,
} from '../../../db/repositories/agentSession'
import { initializeRunReadHistory } from '../../../services/chat/ChatRunReadHistory'
import { resetTerminalChatSessionForNextRun } from '../../../services/chat/ChatSessionRecoveryService'
import { chatTurnLifecycleService as lifecycle } from '../../../services/chat/ChatTurnLifecycleService'
import { CHAT_TEST_ACTOR_PATTERN, type AgentLoopRunInput, type AgentLoopRunResult } from '../../types'
import { capabilityGraphSnapshotIdFromContext, hashText } from '../runtime/loopLifecycle'
import { RunLeaseService } from '../runtime/RunLeaseService'
import { updateRunStopState } from '../runtime/run/sessionRunState'
import { buildWithheldToolScopeRecord } from '../tools/surfaces/resolver'
import { findCanonicalAgentToolRegistryEntry } from '../tools/registry'

export interface ChatAdmission {
  input: AgentLoopRunInput
  systemPrompt: string
  modelId: string | null
  /** The bound model's window; saved with the run, which is what its Details and the chat menu show. */
  contextWindowTokens?: number | null
  tools: readonly NativeToolDefinition[]
  context?: {
    gatedTools?: Parameters<typeof buildWithheldToolScopeRecord>[0]
    withheld_tools?: readonly unknown[]
    policy?: { id?: string | null } | null
    wireTools?: readonly NativeToolDefinition[]
    chat_tool_surface?: string
    capabilityGraphSnapshotId?: string | null
    tool_broker_manifest?: unknown
    proactive_snapshot?: unknown
    onboarding_context?: unknown
    onboarding?: unknown
  }
}

function describeTool(tool: NativeToolDefinition) {
  const definition = findCanonicalAgentToolRegistryEntry(tool.name)
  return {
    name: tool.name, description: tool.description, status: 'available',
    schema_hash: hashText(JSON.stringify(tool.inputSchema ?? {})),
    handler_kind: definition?.handlerKind ?? 'canonical_agent_native',
    coreengine_intent: definition?.coreEngineIntent ?? null,
    aliases: definition?.aliases ?? [], scopes: definition?.scopes ?? ['chat'],
    side_effects: definition?.metadata.side_effects ?? true,
    concurrency_class: definition?.metadata.concurrency_class ?? 'mutation',
  }
}

export async function admitChat({ input, modelId, contextWindowTokens, systemPrompt, tools, context }: ChatAdmission) {
  const { tenantId, agentId, chatTurnId: turnId, agentSessionId: sessionId,
    requestedByUserId: userId, chatSourceMessageId: userMessageId } = input
  const threadId = input.chatThreadId ?? input.sourceEntityId
  if (!turnId || !sessionId || !threadId || !userMessageId || !userId) throw new Error('CHAT_JOB_SCOPE_INCOMPLETE')
  const db = getDatabase()
  const runId = randomUUID()
  const ids = { tenantId, sessionId, turnId, runId, threadId }
  const capabilityGraphSnapshotId = context?.capabilityGraphSnapshotId ?? capabilityGraphSnapshotIdFromContext(context)
  const toolRecords = tools.map(describeTool)
  const available = new Set(tools.map(tool => tool.name))
  const names = new Set((context?.wireTools ?? tools).map(tool => tool.name).filter(name => available.has(name)))
  for (const tool of tools) {
    if (tool.name === 'workspace_read' || tool.name === 'calculate') names.add(tool.name)
  }
  const { session, run } = await db.transaction().execute(async trx => {
    const scope = { tenantId, trx }
    const routed = await loopLifecycleReadRoutedChatSession(scope, sessionId, threadId, agentId, 'canonical')
    if (!routed) throw new Error('CHAT_TURN_SESSION_MISSING')
    const session = await resetTerminalChatSessionForNextRun({ db: trx, tenantId, session: routed })
    const provenance = await loopLifecycleReadRunMessageProvenance(scope, { chatTurnId: turnId, sessionId, threadId })
    if (!provenance) throw new Error('CHAT_TURN_SOURCE_MISSING')
    const origin = provenance.message_params?.origin
    const testOrigin = origin === 'acceptance' || origin === 'lane_test'
    const actor = provenance.test_actor
    const attributed = typeof actor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(actor)
    const snapshot = initializeRunReadHistory({
      schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat',
      ...buildWithheldToolScopeRecord(context?.gatedTools ?? []),
      ...(context?.withheld_tools ? { withheld_tools: context.withheld_tools } : {}),
      sdk_chat: context?.wireTools?.some(tool => tool.name === 'sara_code_mode') ?? false,
      chat_tool_surface: context?.chat_tool_surface ?? 'two_rail',
      // Admission pins include internal executors. The initial model surface also contains carriers.
      initial_wire_tool_names: (context?.wireTools ?? tools).map(tool => tool.name),
      model_requested_native_schema_names: [...names], tools: toolRecords,
      ...(context?.proactive_snapshot ? { proactive: context.proactive_snapshot } : {}),
      ...(context?.onboarding_context || context?.onboarding ? { chat_context: 'onboarding' } : {}),
      ...(testOrigin ? { origin } : {}), ...(attributed ? { test_actor: actor } : {}),
      ...(contextWindowTokens ? { context_budget: { context_window_tokens: contextWindowTokens } } : {}),
    })
    const now = new Date()
    const lease = new RunLeaseService(trx).newLease(runId, now)
    const row = await loopLifecycleInsertRun(scope, {
      id: runId, session_id: sessionId, chat_turn_id: turnId, run_type: input.source,
      execution_mode: 'native', agent_loop_version: 'canonical', decision_state_before: session.decision_state,
      decision_state_after: null, stop_reason: null, prompt_hash: hashText(systemPrompt),
      policy_id: context?.policy?.id ?? null, model_id: modelId,
      tool_scope_hash: hashText(JSON.stringify(toolRecords)), tool_scope_snapshot_json: snapshot,
      action_log_id: null, cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0,
      executed_action_count: 0, error_json: null, started_at: now, finished_at: null, created_at: now, updated_at: now,
      ingress_environment: input.ingressEnvironment ?? null, ingress_release_sha: input.ingressReleaseSha ?? null,
      last_worker_environment: input.workerEnvironment ?? null, last_worker_release_sha: input.workerReleaseSha ?? null,
      lease_owner: lease.owner, lease_expires_at: lease.expiresAt, lease_generation: lease.generation,
    }, attributed || testOrigin ? provenance.provenance_event_id : null, turnId)
    return { session, run: { ...row, lease_owner: lease.owner, lease_generation: lease.generation, lease_expires_at: lease.expiresAt } }
  })

  const fence = { leaseOwner: run.lease_owner, leaseGeneration: run.lease_generation }
  const claim = await lifecycle.claimRun(ids)
  let inactive: AgentLoopRunResult | undefined
  if (claim.kind !== 'claimed') {
    await updateRunStopState({ db, ...ids, ...fence, stopReason: 'chat_turn_' + claim.kind,
      decisionState: claim.kind === 'terminal' ? 'cancelled' : 'blocked', executedActionCount: 0 })
    if (claim.kind === 'busy') {
      await lifecycle.requeueBusyDispatch(ids)
      await lifecycle.dispatchNext({ ...ids, startRequestExecution: true })
    }
    inactive = { sessionId, runId, versionId: 'canonical', actionLogId: null,
      status: claim.kind === 'terminal' ? 'completed' : 'yielded' }
  } else if (claim.turn.thread_id !== threadId || claim.turn.user_message_id !== userMessageId ||
      claim.turn.requested_by_user_id !== userId || claim.turn.tenant_id !== tenantId) {
    throw new Error('CHAT_CLAIM_SOURCE_MISMATCH')
  }
  return { ...ids, ...fence, db, input, userId, userMessageId, run, session, capabilityGraphSnapshotId,
    subprocessResultInputs: claim.kind === 'claimed' ? claim.subprocessResultInputs : undefined,
    sessionVersion: claim.kind === 'claimed' ? claim.sessionVersion : null, inactive }
}

export type ChatOwner = Awaited<ReturnType<typeof admitChat>>
