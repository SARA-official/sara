import * as crypto from 'crypto'
import type { CanonicalAgentHarnessHookPoint } from '../../../toolbroker/harness/CanonicalAgentHarnessHooks'
import { canonicalAgentHarnessHooks } from '../../../toolbroker/harness/CanonicalAgentHarnessHooks'
import { buildModelGuidedChatToolIntentResolution } from '../../../toolbroker/harness/ChatToolIntentResolver'
import { CapabilityGraphSnapshotService } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerSessionService } from '../../../toolbroker/ToolBrokerSessionService'
import type { ToolBrokerRunConstants } from '../../../toolbroker/ToolBrokerRunConstants'
import { agentSessionScope, writeLoopRunSnapshot } from '../../../db/repositories/agentSession'
import { executionError } from '../tools/executor/errors'
import { hashText, persistRuntimeContextBlock, renderToolBrokerSessionBinding } from './loopLifecycle'
import type { resolveSourceRuntime } from './loopLifecycle'
import { composeStateSystemPrompt } from './loopPromptCompaction'
import type { LoopState } from './loopPromptCompaction'
import type { Db } from './loopHelpers'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { RuntimeBoundaryIntervention } from './harnessInterventions'

type Bootstrap = Awaited<ReturnType<typeof prepareLoopBootstrap>>
type EarlyToolScopeKeys = 'sourceRuntime' | 'context' | 'toolBrokerRuntimeScope' | 'sourceAdapter' | 'db' | 'normalizedInput' | 'state' | 'activeUserId' | 'pinnedReadCapabilityVersions'
type LoopToolScopeContext = {
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  context: Bootstrap['context']
  sourceAdapter: Bootstrap['sourceAdapter']
  normalizedInput: Bootstrap['normalizedInput']
  activeUserId: Bootstrap['activeUserId']
  db: Db
  state: LoopState
  recordHarnessBoundary: (input: RuntimeBoundaryIntervention & { occurrenceKey: string }) => Promise<unknown>
  toolBrokerRuntimeScope: { chatThreadId: string; chatTurnId: string | null; capabilityGraphSnapshotId: string | null; toolBrokerRunConstants: ToolBrokerRunConstants; sourceMessageId: string } | null
  pinnedReadCapabilityVersions: { runId: string; snapshotId: string; versions: Readonly<Record<string, readonly string[]>> } | null
  toolBrokerHarnessEnabled: boolean
  excludedToolBrokerRunIds: Set<string>
  toolBrokerSessionBaselineRunId: string | null
}

export const invokeHarnessHooks = async (ctx: LoopToolScopeContext,
    point: CanonicalAgentHarnessHookPoint,
    input: {
      toolName?: string | null
      payload?: Record<string, unknown> | null
      resolution?: Record<string, unknown> | null
      outcome?: 'success' | 'error' | 'cancelled' | 'timed_out' | null
    } = {}
  ): Promise<string | null> => {
    const outcome = await canonicalAgentHarnessHooks.dispatch({
      point,
      tenantId: ctx.normalizedInput.tenantId,
      userId: ctx.activeUserId ?? null,
      agentId: ctx.normalizedInput.agentId,
      sourceType: ctx.sourceRuntime.sourceType,
      sourceEntityId: ctx.sourceRuntime.sourceEntityId,
      sessionId: ctx.state.session.id,
      runId: ctx.state.run.id,
      toolName: input.toolName ?? null,
      payload: input.payload ?? null,
      resolution: input.resolution ?? null,
      outcome: input.outcome ?? null,
    })
    for (const warning of outcome.warnings) {
      await persistRuntimeContextBlock({
        db: ctx.db,
        sessionId: ctx.state.session.id,
        tenantId: ctx.normalizedInput.tenantId,
        blockType: 'harness_hook_warning',
        content: `Low-risk harness hook ${warning.hook_id} failed: ${warning.message}`,
        metadata: { point, hook_id: warning.hook_id },
      })
    }
    if (!outcome.blocked) return null
    // Tool preflight refusals are recorded once by refusedExecution, with the actual call ID.
    if (point !== 'before_tool_execution' && point !== 'memory_candidate_creation') {
      await ctx.recordHarnessBoundary({ kind: 'refusal', reason: 'harness_hook',
        occurrenceKey: `hook:${point}:${crypto.randomUUID()}` })
    }
    ctx.state.compactionPolicyGates.push({
      gate_id: outcome.blocked.hook_id,
      point,
    })
    await persistRuntimeContextBlock({
      db: ctx.db,
      sessionId: ctx.state.session.id,
      tenantId: ctx.normalizedInput.tenantId,
      blockType: 'harness_hook_blocked',
      content: `Policy harness hook ${outcome.blocked.hook_id} blocked ${point}: ${outcome.blocked.message}`,
      metadata: { point, hook_id: outcome.blocked.hook_id },
    })
    return executionError(
      `A required runtime policy hook blocked this operation (${outcome.blocked.hook_id}).`
    )
  }

export const initializeChatToolScope = async (ctx: Pick<LoopToolScopeContext, EarlyToolScopeKeys>) => {
    if (ctx.sourceRuntime.sourceType === 'chat' && ctx.toolBrokerRuntimeScope) {
      const sourceMessageId = ctx.toolBrokerRuntimeScope.sourceMessageId
      const toolDefinitions = ctx.sourceAdapter.getToolDefinitions(ctx.context)
      const snapshotId = ctx.toolBrokerRuntimeScope.capabilityGraphSnapshotId
      // Server admission must see the entire pinned inventory, not the prompt's byte-bounded view.
      const snapshotService = new CapabilityGraphSnapshotService(ctx.db)
      const pinnedSnapshot = snapshotId
        ? await ctx.toolBrokerRuntimeScope.toolBrokerRunConstants.pinnedGraph({
            tenantId: ctx.normalizedInput.tenantId, agentSessionRunId: ctx.state.run.id,
            capabilityGraphSnapshotId: snapshotId,
          }, () => snapshotService.getSnapshotById(ctx.normalizedInput.tenantId, snapshotId))
        : null
      ctx.pinnedReadCapabilityVersions = null
      if (pinnedSnapshot && snapshotId && pinnedSnapshot.reference.id === snapshotId) {
        const versions: Record<string, string[]> = Object.create(null)
        for (const { card } of pinnedSnapshot.snapshot.capabilities) {
          const entries = versions[card.id] ??= []
          if (!entries.includes(card.version)) entries.push(card.version)
        }
        ctx.pinnedReadCapabilityVersions = { runId: ctx.state.run.id, snapshotId, versions }
      }
      const resolution = buildModelGuidedChatToolIntentResolution({
        tenantId: ctx.normalizedInput.tenantId,
        userId: ctx.activeUserId,
        agentId: ctx.normalizedInput.agentId,
        chatThreadId: ctx.sourceRuntime.sourceEntityId,
        chatTurnId: ctx.normalizedInput.chatTurnId ?? null,
        agentSessionId: ctx.state.session.id,
        sourceMessageId,
        userText: '',
        selectedToolHints: [],
        sidecarDecision: null,
        availableNativeToolNames: toolDefinitions.map((tool) => tool.name),
        modelManifest: pinnedSnapshot
          ? snapshotService.buildCompleteModelManifest(pinnedSnapshot.snapshot)
          : null,
        capabilityGraphSnapshotId: snapshotId,
      })
      const scopedToolHash = hashText(
        JSON.stringify(
          toolDefinitions.map((tool) => ({
            name: tool.name,
            description: tool.description,
          }))
        )
      )
      const nextToolScopeSnapshot = {
        ...ctx.state.run.tool_scope_snapshot_json,
        semantic_broker_surface: {
          schema: resolution.schema,
          status: resolution.status,
          route: resolution.route,
          capability_graph_snapshot_id: snapshotId,
          capability_refs: resolution.capability_refs,
          preflight_errors: resolution.preflight_errors,
          normalizer: resolution.normalizer,
          actual_tool_names: toolDefinitions.map((tool) => tool.name),
          user_text_classified: false,
        },
      }
      ctx.state.toolIntentResolution = resolution
      ctx.state.runtimeToolIntentPrompt = null
      ctx.state.systemPrompt = composeStateSystemPrompt(ctx.state)
      ctx.state.run.tool_scope_hash = scopedToolHash
      ctx.state.run.tool_scope_snapshot_json = nextToolScopeSnapshot
      await writeLoopRunSnapshot(agentSessionScope(ctx.normalizedInput.tenantId, ctx.db), ctx.state.run.id, {
        tool_scope_hash: scopedToolHash, tool_scope_snapshot_json: nextToolScopeSnapshot, updated_at: new Date(),
      })
    }

  }

export const ensureToolBrokerSessionForCurrentTurn = async (ctx: LoopToolScopeContext): Promise<string | null> => {
    if (!ctx.toolBrokerHarnessEnabled || !ctx.toolBrokerRuntimeScope) {
      throw new Error(
        'TOOL_BROKER_SESSION_REQUIRED: semantic Chat reads require the durable Tool Broker harness.'
      )
    }
    if (ctx.state.toolBrokerSessionId) return ctx.state.toolBrokerSessionId
    try {
      const sessionBootstrap = await new ToolBrokerSessionService(ctx.db as any).startOrReuse({
        tenantId: ctx.normalizedInput.tenantId,
        agentSessionId: ctx.state.session.id,
        chatThreadId: ctx.toolBrokerRuntimeScope.chatThreadId,
        originChatTurnId: ctx.toolBrokerRuntimeScope.chatTurnId,
        capabilityGraphSnapshotId: ctx.toolBrokerRuntimeScope.capabilityGraphSnapshotId,
        // The source message remains linked by id. Do not duplicate untrusted
        // user text into a durable session prompt or summary.
        goal: 'Semantic Tool Broker work for this chat turn',
        state: { source_message_id: ctx.toolBrokerRuntimeScope.sourceMessageId },
        summary: { route: 'model_guided' },
        sourceRefs: [
          {
            kind: 'chat_message',
            entity_type: 'chat_message',
            entity_id: ctx.toolBrokerRuntimeScope.sourceMessageId,
          },
        ],
        excludedAgentSessionRunIds: ctx.excludedToolBrokerRunIds,
      })
      ctx.state.toolBrokerSessionId = sessionBootstrap.session.id
      ctx.toolBrokerSessionBaselineRunId = sessionBootstrap.session.last_broker_run_id ?? null
      if (ctx.state.runtimeToolIntentPrompt) {
        ctx.state.runtimeToolIntentPrompt = `${ctx.state.runtimeToolIntentPrompt}\n\n${renderToolBrokerSessionBinding(
          sessionBootstrap.session.id
        )}`
        ctx.state.systemPrompt = composeStateSystemPrompt(ctx.state)
      }
      return ctx.state.toolBrokerSessionId
    } catch (error) {
      throw new Error(
        `TOOL_BROKER_SESSION_REQUIRED: ${
          error instanceof Error ? error.message : 'durable session creation failed'
        }`
      )
    }
  }
