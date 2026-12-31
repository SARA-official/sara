// Register the domain-owned adapters. Each adapter owns its tool policy and source binding.
import { canonicalAgentChatAdapter } from './chat/adapter'
export { canonicalAgentChatAdapter }
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../tools/executor'
import {
  loadCanonicalAgentChoreContext,
  type CanonicalAgentChoreContextBundle,
  type CanonicalAgentChoreContextLoadInput,
} from './chore/context'
import {
  loadCanonicalAgentResearchContext,
  type CanonicalAgentResearchContextBundle,
  type CanonicalAgentResearchContextLoadInput,
} from './research/context'
import { renderCanonicalAgentChorePrompt } from './chore/prompt'
import { renderCanonicalAgentResearchPrompt } from './research/prompt'
import { canonicalAgentRoutineAdapter, canonicalAgentMailRoutineAdapter } from './routine/adapter'
import {
  compileProviderSafeJsonSchema,
  getCanonicalAgentToolRegistryEntry,
  resolveCanonicalAgentToolSurface,
  listCanonicalAgentToolRegistryEntries,
} from '../tools'
import {
  RESEARCH_RESULT_SUBMIT_TOOL_NAME,
  researchChildStructuredCompletionSchema,
} from '../subprocess/childTerminalization'
import { upgradeCanonicalAgentToolErrorForAgent } from '../tools/contracts'
import type {
  ChatMessage as SourceChatMessage,
  LoopStopDecision,
  NativeToolDefinition,
  CanonicalAgentSourceAdapter,
  CanonicalAgentSourceType,
} from './types'
import { canonicalAgentTaskAdapter } from './task/adapter'

function buildChoreAdapter(): CanonicalAgentSourceAdapter<CanonicalAgentChoreContextBundle> {
  const resolveChoreSurface = (input: CanonicalAgentChoreContextBundle) =>
    resolveCanonicalAgentToolSurface({
      sourceType: 'chore',
      tenantId: input.tenantId,
      capabilities: {
        ...(input.tool_capabilities ?? {}),
        hasActiveUser: Boolean(input.currentInteraction?.id),
      },
    })
  return {
    sourceType: 'chore',
    async loadContext(
      input: CanonicalAgentChoreContextLoadInput,
      db: Parameters<typeof loadCanonicalAgentChoreContext>[1]
    ) {
      return loadCanonicalAgentChoreContext(input, db)
    },
    renderPrompt(input: {
      context: CanonicalAgentChoreContextBundle
      requestedByUserId?: string | null
    }) {
      const toolDefinitions = resolveCanonicalAgentToolSurface({
        sourceType: 'chore',
        tenantId: input.context.tenantId,
        capabilities: {
          ...(input.context.tool_capabilities ?? {}),
          hasActiveUser: Boolean(input.context.currentInteraction?.id),
        },
      }).tools
      return renderCanonicalAgentChorePrompt({
        context: input.context,
        requestedByUserId: input.requestedByUserId ?? null,
        toolDefinitions,
      })
    },
    getToolDefinitions(input: CanonicalAgentChoreContextBundle) {
      return resolveChoreSurface(input).tools
    },
    getWithheldTools(input: CanonicalAgentChoreContextBundle) {
      return resolveChoreSurface(input).gatedTools
    },
    async executeTool(input: CanonicalAgentExecutorInput) {
      return upgradeCanonicalAgentToolErrorForAgent(await executeCanonicalAgentTool(input))
    },
    buildInitialTranscript(
      context: CanonicalAgentChoreContextBundle,
      reason: string,
      previousSnapshotAt: Date | null
    ): SourceChatMessage[] {
      const lines = [`SYSTEM WAKEUP: You are resuming a silent AI chore. Reason: ${reason}.`]
      if (previousSnapshotAt) {
        lines.push(`Last session snapshot: ${previousSnapshotAt.toISOString()}.`)
      }
      return [{ role: 'user', content: lines.join(' ') }]
    },
    async injectHiddenFields(
      input: CanonicalAgentChoreContextBundle
    ): Promise<Record<string, unknown>> {
      return {
        origin_source_type: input.chore.origin_source_type,
        origin_source_id: input.chore.origin_source_id,
        origin_message_id: input.chore.origin_message_id,
        origin_session_id: input.chore.origin_session_id,
        origin_run_id: input.chore.origin_run_id,
      }
    },
    async finalizeNoToolTurn(input: CanonicalAgentChoreContextBundle): Promise<LoopStopDecision> {
      return ['done', 'failed', 'cancelled'].includes(input.chore.status)
        ? { kind: 'end_turn', reason: `chore_${input.chore.status}` }
        : { kind: 'continue' }
    },
  }
}

function resolveResearchToolDefinitions(
  dispatch: CanonicalAgentResearchContextBundle['dispatch']
): NativeToolDefinition[] {
  const allowed = new Set(dispatch.allowed_tools_json)
  const dispatchAuthorizedTools = listCanonicalAgentToolRegistryEntries()
    .filter((entry) => allowed.has(entry.name))
    .map((entry) => entry.definition)
  // Terminal submission is the research runtime's server-owned output channel, not a dispatch
  // capability. It is always present for research children and never enters the shared registry.
  return [
    ...dispatchAuthorizedTools,
    {
      name: RESEARCH_RESULT_SUBMIT_TOOL_NAME,
      description:
        'Submit the completed research result. Call this as the sole tool call in the turn, with exactly the required result_json, evidence_refs, artifact_refs, created_refs, unresolved, and next_actions fields. The server validates the envelope and dispatch output contract before terminalizing the child.',
      inputSchema: compileProviderSafeJsonSchema(researchChildStructuredCompletionSchema),
    },
  ]
}

function buildResearchWakeMessage(
  context: CanonicalAgentResearchContextBundle,
  reason: string
): string {
  return [
    `SYSTEM WAKEUP: You are running a detached research subprocess. Reason: ${reason}.`,
    `Objective: ${context.dispatch.objective}`,
    `Deadline: ${context.dispatch.deadline_at.toISOString()}`,
  ].join(' ')
}

/**
 * A detached research subprocess is a canonical research source, not a Task row with a dispatch
 * ID. CoreEngine subprocess spawn writes `source_entity_type: 'agent_subprocess_dispatch'` and
 * `source_entity_id: dispatchId`; the loop passes that ID as `sourceEntityId`, while the context
 * loader names the same identity `dispatchId`.
 *
 * Tool exposure is derived from the dispatch's own pre-authorized `allowed_tools_json`, not from
 * `resolveCanonicalAgentToolSurface`'s source-scoped policy: that resolver's
 * `CanonicalAgentToolSourceScope` is a closed `'chat' | 'task' | 'chore'` union
 * (`canonical/tools/registry.ts`) with per-tool scope assignments that are a separate,
 * out-of-scope policy decision, not this step's to make.
 */
function buildResearchAdapter(): CanonicalAgentSourceAdapter<CanonicalAgentResearchContextBundle> {
  return {
    sourceType: 'research',
    async loadContext(
      input: Omit<CanonicalAgentResearchContextLoadInput, 'dispatchId'> & {
        dispatchId?: string | null
        sourceEntityId?: string | null
      },
      db: Parameters<typeof loadCanonicalAgentResearchContext>[1]
    ) {
      const dispatchId = input.sourceEntityId ?? input.dispatchId
      if (
        !dispatchId ||
        (input.sourceEntityId && input.dispatchId && input.sourceEntityId !== input.dispatchId)
      ) {
        throw new Error('AI_EMPLOYEE_RESEARCH_SOURCE_ID_INVALID')
      }
      return loadCanonicalAgentResearchContext({ ...input, dispatchId }, db)
    },
    renderPrompt(input: {
      context: CanonicalAgentResearchContextBundle
      requestedByUserId?: string | null
    }) {
      return renderCanonicalAgentResearchPrompt({
        context: input.context,
        requestedByUserId: input.requestedByUserId ?? null,
        toolDefinitions: resolveResearchToolDefinitions(input.context.dispatch),
      })
    },
    getToolDefinitions(input: CanonicalAgentResearchContextBundle) {
      return resolveResearchToolDefinitions(input.dispatch)
    },
    async executeTool(input: CanonicalAgentExecutorInput) {
      return upgradeCanonicalAgentToolErrorForAgent(await executeCanonicalAgentTool(input))
    },
    buildInitialTranscript(
      context: CanonicalAgentResearchContextBundle,
      reason: string,
      _previousSnapshotAt: Date | null
    ): SourceChatMessage[] {
      return [{ role: 'user', content: buildResearchWakeMessage(context, reason) }]
    },
    async injectHiddenFields(
      input: CanonicalAgentResearchContextBundle
    ): Promise<Record<string, unknown>> {
      return {
        dispatch_id: input.dispatch.id,
        root_session_id: input.dispatch.root_session_id,
        parent_session_id: input.dispatch.parent_session_id,
        parent_run_id: input.dispatch.parent_run_id,
        parent_step_id: input.dispatch.parent_step_id,
        parent_tool_call_id: input.dispatch.parent_tool_call_id,
        child_session_id: input.dispatch.child_session_id,
        deadline_at: input.dispatch.deadline_at.toISOString(),
      }
    },
    async finalizeNoToolTurn(
      input: CanonicalAgentResearchContextBundle
    ): Promise<LoopStopDecision> {
      return ['done', 'blocked', 'cancelled'].includes(input.task.status)
        ? { kind: 'end_turn', reason: `research_${input.task.status}` }
        : { kind: 'continue' }
    },
  }
}

export const canonicalAgentChoreAdapter = buildChoreAdapter()
export const canonicalAgentResearchAdapter = buildResearchAdapter()

export const canonicalAgentSourceAdapters: Record<
  CanonicalAgentSourceType,
  CanonicalAgentSourceAdapter<any>
> = {
  task: canonicalAgentTaskAdapter,
  chat: canonicalAgentChatAdapter,
  chore: canonicalAgentChoreAdapter,
  research: canonicalAgentResearchAdapter,
  routine: canonicalAgentRoutineAdapter,
  mail_routine: canonicalAgentMailRoutineAdapter,
}

export function getCanonicalAgentSourceAdapter(
  sourceType: CanonicalAgentSourceType
): CanonicalAgentSourceAdapter<any> {
  return canonicalAgentSourceAdapters[sourceType]
}
