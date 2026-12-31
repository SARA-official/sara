import type { AgentLoopSourceType } from '../../types'
import type { TaskPromptService } from '../../../services/TaskPromptService'
import type { CapabilityPromotionService, ActiveChatProcedureSelection } from '../../../capabilities/CapabilityPromotionService'
import type { CanonicalAgentContextItem, CanonicalAgentContextBuildResult } from '../../../toolbroker/harness/CanonicalAgentContextBuilder'
import {
  buildProcedureSkillContextItem,
  buildProcedureSkillRefusalContextItem,
  CapabilityProcedureSkillError,
  PROCEDURE_SKILL_SELECTION_SCHEMA,
  type CapabilityProcedureSkillService,
  type ProcedureSkillPin,
  type ProcedureSkillSelectionManifest,
  type ProcedureSkillSelectionOutcome,
} from '../../../capabilities/CapabilityProcedureSkillService'

export interface PreparedTaskProcedureSkillSelection {
  contextItems: CanonicalAgentContextItem[]
  pins: ProcedureSkillPin[]
  manifest: ProcedureSkillSelectionManifest
}

type TaskPromptPublishedRevisionReader = Pick<TaskPromptService, 'getPublishedRevision'>
type ProcedureSkillRuntimeService = Pick<
  CapabilityProcedureSkillService,
  'loadProcedureSkill' | 'recordRunPin'
>
type ChatProcedureSelectionReader = Pick<
  CapabilityPromotionService,
  'getActiveChatProcedureSelection'
>

async function loadProcedureSkillSelection(input: {
  tenantId: string
  authorizedToolNames: readonly string[]
  selectors: readonly { skill_id: string; version: number }[]
  procedureSkillService: ProcedureSkillRuntimeService
}): Promise<{
  contextItems: CanonicalAgentContextItem[]
  pins: ProcedureSkillPin[]
  outcomes: ProcedureSkillSelectionOutcome[]
}> {
  const contextItems: CanonicalAgentContextItem[] = []
  const pins: ProcedureSkillPin[] = []
  const outcomes: ProcedureSkillSelectionOutcome[] = []
  for (const selector of input.selectors) {
    try {
      const loaded = await input.procedureSkillService.loadProcedureSkill({
        tenantId: input.tenantId,
        skillId: selector.skill_id,
        version: selector.version,
        authorizedToolNames: input.authorizedToolNames,
      })
      contextItems.push(buildProcedureSkillContextItem(loaded))
      pins.push(loaded.pin)
      outcomes.push({
        status: 'loaded',
        skill_id: loaded.skill_id,
        version: loaded.version,
        content_hash: loaded.content_hash,
      })
    } catch (error) {
      if (!(error instanceof CapabilityProcedureSkillError)) throw error
      contextItems.push(buildProcedureSkillRefusalContextItem(error))
      outcomes.push({
        status: 'refused',
        skill_id: selector.skill_id,
        version: selector.version,
        code: error.code,
        ...(error.details.approval_state ? { approval_state: error.details.approval_state } : {}),
        ...(error.details.missing_tools ? { missing_tools: [...error.details.missing_tools] } : {}),
        ...(error.details.unsupported_prerequisites
          ? { unsupported_prerequisites: [...error.details.unsupported_prerequisites] }
          : {}),
      })
    }
  }
  return { contextItems, pins, outcomes }
}

/**
 * Resolves Task-only procedure guidance from one published task-prompt revision. The selector and
 * tool profile are both server-derived; typed capability refusals remain visible context, while
 * infrastructure failures abort the run before a provider is constructed.
 */
export async function prepareTaskProcedureSkillSelection(input: {
  sourceType: AgentLoopSourceType
  tenantId: string
  authorizedToolNames: readonly string[]
  taskPromptService: TaskPromptPublishedRevisionReader
  procedureSkillService: ProcedureSkillRuntimeService
}): Promise<PreparedTaskProcedureSkillSelection | null> {
  if (input.sourceType !== 'task') return null
  const revision = await input.taskPromptService.getPublishedRevision(input.tenantId)
  const selectors = revision?.context_policy_json.procedure_skills ?? []
  if (!revision || selectors.length === 0) return null

  const { contextItems, pins, outcomes } = await loadProcedureSkillSelection({
    tenantId: input.tenantId,
    authorizedToolNames: input.authorizedToolNames,
    selectors,
    procedureSkillService: input.procedureSkillService,
  })

  return {
    contextItems,
    pins,
    manifest: {
      schema: PROCEDURE_SKILL_SELECTION_SCHEMA,
      source: 'task_prompt_revision.context_policy_json.procedure_skills',
      task_prompt_revision_id: revision.id,
      task_prompt_revision_hash: revision.revision_hash,
      outcomes,
    },
  }
}

/**
 * Resolves Chat-only procedure guidance from the tenant's single exact APPLIED Capability Engine
 * selector. The selector is never inferred from latest capability state, and the same loader and
 * source-adapter tool profile used for Task procedures retain every approval and prerequisite gate.
 */
export async function prepareChatProcedureSkillSelection(input: {
  sourceType: AgentLoopSourceType
  tenantId: string
  authorizedToolNames: readonly string[]
  selectionReader: ChatProcedureSelectionReader
  procedureSkillService: ProcedureSkillRuntimeService
}): Promise<PreparedTaskProcedureSkillSelection | null> {
  if (input.sourceType !== 'chat') return null
  const selection: ActiveChatProcedureSelection | null =
    await input.selectionReader.getActiveChatProcedureSelection(input.tenantId)
  if (!selection) return null

  const { contextItems, pins, outcomes } = await loadProcedureSkillSelection({
    tenantId: input.tenantId,
    authorizedToolNames: input.authorizedToolNames,
    selectors: selection.skill_refs,
    procedureSkillService: input.procedureSkillService,
  })
  return {
    contextItems,
    pins,
    manifest: {
      schema: PROCEDURE_SKILL_SELECTION_SCHEMA,
      source: 'capability_promotion.applied_chat_procedure_selection',
      promotion_id: selection.promotion_id,
      selector_capability_id: selection.capability_id,
      selector_capability_version_id: selection.capability_version_id,
      selector_artifact_id: selection.selector_artifact_id,
      selector_content_hash: selection.selector_content_hash,
      selected_skill_refs: selection.skill_refs.map((ref) => ({ ...ref })),
      outcomes,
    },
  }
}

export function assertPreparedTaskProcedureSkillsIncluded(
  prepared: PreparedTaskProcedureSkillSelection,
  build: Pick<CanonicalAgentContextBuildResult, 'items'>
): void {
  const wantedRefs = prepared.contextItems.flatMap((item) => item.refs ?? [])
  const includedRefs = new Set(build.items.flatMap((item) => item.refs ?? []))
  if (
    wantedRefs.length !== prepared.contextItems.length ||
    wantedRefs.some((ref) => !includedRefs.has(ref))
  ) {
    throw new CapabilityProcedureSkillError(
      'SKILL_CONTEXT_BUDGET_EXCEEDED',
      'The complete published procedure-skill selection did not fit the runtime context budget.'
    )
  }
}

export function assertPreparedTaskProcedureSkillsRendered(
  prepared: PreparedTaskProcedureSkillSelection,
  systemPrompt: string
): void {
  const wantedRefs = prepared.contextItems.flatMap((item) => item.refs ?? [])
  if (
    wantedRefs.length !== prepared.contextItems.length ||
    wantedRefs.some((ref) => !systemPrompt.includes(`refs=${ref}]:`))
  ) {
    throw new CapabilityProcedureSkillError(
      'SKILL_CONTEXT_BUDGET_EXCEEDED',
      'The complete published procedure-skill selection is not present in the provider prompt.'
    )
  }
}

