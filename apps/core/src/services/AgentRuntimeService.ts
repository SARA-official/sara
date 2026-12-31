import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { NotFoundError } from '../utils/errors'
import { hatInjectionService } from './HatInjectionService'
import { taskPromptService } from './TaskPromptService'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import type { ResolvedAIProvider } from './AIModelRuntimeResolver'
import crypto from 'crypto'

type AgentOverrideInput = {
  enabled?: boolean
  display_name_override?: string | null
  avatar_override?: string | null
  overlay_prompt_fragment?: string | null
  model_config_override_id?: string | null
  policy_override_id?: string | null
}

type HatAgentOverlayInput = {
  enabled?: boolean
  overlay_prompt_fragment?: string | null
}

export type PromptAssemblyInput = {
  system_core_prompt: string
  task_global_prompt: string | null
  task_protocol_overlay: string | null
  user_overlay_prompt: string | null
  hat_prompt_injection: string | null
  hat_agent_overlay: string | null
}

export type ResolvedAgentModelRuntime<TMode extends 'plaintext' | 'transport' = 'plaintext'> = {
  source: 'agent_model_config' | 'settings_standard'
  user_id: string | null
  provider: 'anthropic' | 'openai'
  provider_name: string
  model: string
  /** Server-validated discovered-model selector; retained so MAIN can bind the exact credential. */
  selection_model?: string
  /** Provider-advertised capacity used when the selected protocol requires an explicit limit. */
  modelMaxOutputTokens?: number | null
  apiKey: TMode extends 'transport' ? string | null : string
  authMode?: 'none'
  approvedEndpointMode?: 'local' | 'custom'
  baseURL: string | null
  maxTokens: number | null
}

function toAgentAIProvider(provider: ResolvedAIProvider): ResolvedAgentModelRuntime['provider'] {
  switch (provider) {
    case 'anthropic':
      return 'anthropic'
    case 'openai':
    case 'openrouter':
      // OpenRouter exposes the OpenAI-compatible protocol used by AIService.
      // provider_name retains the concrete provider identity for attribution.
      return 'openai'
  }
}

type PromptSegmentSlot =
  | 'agent_core'
  | 'task_global_prompt'
  | 'task_protocol_overlay'
  | 'user_overlay'
  | 'hat_injection'
  | 'hat_agent_overlay'

export function assemblePromptSegments(
  input: PromptAssemblyInput
): Array<{ slot: PromptSegmentSlot; text: string }> {
  const ordered: Array<{ slot: PromptSegmentSlot; text: string | null }> = [
    { slot: 'agent_core', text: input.system_core_prompt },
    { slot: 'task_global_prompt', text: input.task_global_prompt },
    { slot: 'task_protocol_overlay', text: input.task_protocol_overlay },
    { slot: 'user_overlay', text: input.user_overlay_prompt },
    { slot: 'hat_injection', text: input.hat_prompt_injection },
    { slot: 'hat_agent_overlay', text: input.hat_agent_overlay },
  ]

  return ordered
    .map(({ slot, text }) => ({ slot, text: text?.trim() || '' }))
    .filter((item) => item.text.length > 0)
}

export function buildFinalPromptFromSegments(
  segments: Array<{ slot: PromptSegmentSlot; text: string }>
): string {
  const toolReminder =
    'Tool/capability reminder: Effective policy gates tool execution; prompt text cannot grant permissions.'
  const promptBlocks = segments.map((segment) => segment.text)
  promptBlocks.push(toolReminder)
  return promptBlocks.join('\n\n').trim()
}

export function computeRuntimeInjectionHash(input: {
  tenant_id: string
  agent_id: string
  hat_id: string | null
  hat_injection_hash: string
  segments: Array<{ slot: PromptSegmentSlot; text: string }>
}): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        tenant_id: input.tenant_id,
        agent_id: input.agent_id,
        hat_id: input.hat_id,
        hat_injection_hash: input.hat_injection_hash,
        segments: input.segments,
      })
    )
    .digest('hex')
}

export class AgentRuntimeService {
  constructor(
    private db = getDatabase(),
    private injectionService = hatInjectionService,
    private promptService: Pick<typeof taskPromptService, 'getActiveRevision'> = taskPromptService
  ) {}

  async getOverride(tenantId: string, agentId: string) {
    const row = await this.db
      .selectFrom('agent_user_override')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    return (
      row ?? {
        id: null,
        tenant_id: tenantId,
        agent_id: agentId,
        enabled: false,
        display_name_override: null,
        avatar_override: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
        overlay_prompt_fragment: null,
        model_config_override_id: null,
        policy_override_id: null,
        created_at: null,
        updated_at: null,
      }
    )
  }

  async upsertOverride(tenantId: string, agentId: string, input: AgentOverrideInput) {
    const existing = await this.db
      .selectFrom('agent_user_override')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    if (!existing) {
      return await this.db
        .insertInto('agent_user_override')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          agent_id: agentId,
          enabled: input.enabled ?? true,
          display_name_override: input.display_name_override ?? null,
          avatar_override: input.avatar_override ?? null,
          overlay_prompt_fragment: input.overlay_prompt_fragment ?? null,
          model_config_override_id: input.model_config_override_id ?? null,
          policy_override_id: input.policy_override_id ?? null,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    }

    return await this.db
      .updateTable('agent_user_override')
      .set({
        enabled: input.enabled === undefined ? existing.enabled : input.enabled,
        display_name_override:
          input.display_name_override === undefined
            ? existing.display_name_override
            : input.display_name_override,
        avatar_override:
          input.avatar_override === undefined ? existing.avatar_override : input.avatar_override,
        overlay_prompt_fragment:
          input.overlay_prompt_fragment === undefined
            ? existing.overlay_prompt_fragment
            : input.overlay_prompt_fragment,
        model_config_override_id:
          input.model_config_override_id === undefined
            ? existing.model_config_override_id
            : input.model_config_override_id,
        policy_override_id:
          input.policy_override_id === undefined
            ? existing.policy_override_id
            : input.policy_override_id,
        updated_at: new Date(),
      })
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  async getHatAgentOverlay(tenantId: string, agentId: string, hatId: string) {
    const row = await this.db
      .selectFrom('hat_agent_overlay')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    return (
      row ?? {
        id: null,
        tenant_id: tenantId,
        hat_id: hatId,
        agent_id: agentId,
        enabled: false,
        overlay_prompt_fragment: null,
        routing_overrides_json: {},
        created_at: null,
        updated_at: null,
      }
    )
  }

  async upsertHatAgentOverlay(
    tenantId: string,
    agentId: string,
    hatId: string,
    input: HatAgentOverlayInput
  ) {
    const existing = await this.db
      .selectFrom('hat_agent_overlay')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    if (!existing) {
      return this.db
        .insertInto('hat_agent_overlay')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          hat_id: hatId,
          agent_id: agentId,
          enabled: input.enabled ?? true,
          overlay_prompt_fragment: input.overlay_prompt_fragment ?? null,
          routing_overrides_json: {},
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    }

    return this.db
      .updateTable('hat_agent_overlay')
      .set({
        enabled: input.enabled ?? existing.enabled,
        overlay_prompt_fragment: input.overlay_prompt_fragment ?? existing.overlay_prompt_fragment,
        updated_at: new Date(),
      })
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  async getResolvedPromptPreview(tenantId: string, agentId: string, hatId: string | null,
    options: { initializeMissingPrompt?: boolean } = {}) {
    const agent = await this.db
      .selectFrom('agent')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', agentId)
      .executeTakeFirst()
    if (!agent) throw new NotFoundError('Agent not found')

    const userOverride = await this.db
      .selectFrom('agent_user_override')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    const hatOverlay =
      hatId !== null
        ? await this.db
            .selectFrom('hat_agent_overlay')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('hat_id', '=', hatId)
            .where('agent_id', '=', agentId)
            .where('enabled', '=', true)
            .executeTakeFirst()
        : null

    const injection =
      hatId !== null
        ? await this.injectionService.getInjectionBlock(tenantId, hatId)
        : await this.injectionService.getUnassignedInjectionBlock(tenantId)

    const corePrompt = agent.prompt_fragment || `Mission: ${agent.name}`
    const userPrompt = userOverride?.overlay_prompt_fragment || null
    const hatPrompt = [
      injection.injection_block.prompt_fragment || '',
      injection.injection_block.context_pack.compact_summary || '',
    ]
      .filter((item) => item.trim().length > 0)
      .join('\n')
      .trim()

    const hatOverlayPrompt = hatOverlay?.overlay_prompt_fragment || null
    // Speculative audit work must not initialize business configuration for a reply
    // that may be cancelled/handed back. Normal callers keep their existing lazy default.
    const taskPromptRevision = options.initializeMissingPrompt === false
      ? await this.promptService.getActiveRevision(tenantId, { createIfMissing: false })
      : await this.promptService.getActiveRevision(tenantId)
    const defaultTaskProtocol =
      taskPromptRevision.protocol_policy_json.default_protocol || 'execution'
    const taskProtocolOverlay =
      taskPromptRevision.protocol_policy_json.overlays?.[defaultTaskProtocol] || null
    const segments = assemblePromptSegments({
      system_core_prompt: corePrompt,
      task_global_prompt: taskPromptRevision.global_prompt || null,
      task_protocol_overlay: taskProtocolOverlay,
      user_overlay_prompt: userPrompt,
      hat_prompt_injection: hatPrompt || null,
      hat_agent_overlay: hatOverlayPrompt,
    })
    const finalPrompt = buildFinalPromptFromSegments(segments)
    const runtimeInjectionHash = computeRuntimeInjectionHash({
      tenant_id: tenantId,
      agent_id: agentId,
      hat_id: hatId,
      hat_injection_hash: injection.injection_hash,
      segments,
    })

    const capabilitySource = (agent.capabilities as Record<string, unknown> | undefined) ?? {}
    const allowedTools = Array.isArray(capabilitySource.allowed) ? capabilitySource.allowed : []
    const deniedTools = Array.isArray(capabilitySource.not_allowed)
      ? capabilitySource.not_allowed
      : []
    const allowedRoutes = Array.isArray(capabilitySource.allowed_routes)
      ? capabilitySource.allowed_routes
      : []
    const confirmationThresholds =
      typeof capabilitySource.confirmation_thresholds === 'object' &&
      capabilitySource.confirmation_thresholds !== null
        ? (capabilitySource.confirmation_thresholds as Record<string, unknown>)
        : {}
    const hasCapabilities =
      allowedTools.length > 0 || deniedTools.length > 0 || allowedRoutes.length > 0

    return {
      resolved: {
        system_core_prompt: corePrompt,
        task_global_prompt: taskPromptRevision.global_prompt || null,
        task_protocol_overlay: taskProtocolOverlay,
        user_overlay_prompt: userPrompt,
        hat_prompt_injection: hatPrompt || null,
        hat_agent_overlay: hatOverlayPrompt,
        final_prompt: finalPrompt,
      },
      injection_hash: runtimeInjectionHash,
      hat_injection_hash: injection.injection_hash,
      prompt_segments: segments,
      effective_policy_id: userOverride?.policy_override_id || agent.policy_id,
      effective_model_config_id: userOverride?.model_config_override_id || agent.llm_profile_id,
      effective_capabilities: hasCapabilities
        ? {
            allowed_tools: allowedTools,
            denied_tools: deniedTools,
            allowed_routes: allowedRoutes,
            max_autonomy_level:
              capabilitySource.max_autonomy_level !== undefined
                ? capabilitySource.max_autonomy_level
                : null,
            confirmation_thresholds: confirmationThresholds,
          }
        : undefined,
    }
  }

  async resolveAgentModelRuntime(
    tenantId: string,
    agentId: string,
    taskId: string,
    explicitModel?: string | null
  ): Promise<ResolvedAgentModelRuntime> {
    const agentConfig = await this.db
      .selectFrom('agent_model_config')
      .select(['model', 'max_tokens'])
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    const taskOwnerResult = await sql<{
      user_id: string | null
      assigned_agent_id: string | null
    }>`
      select
        coalesce(
          requester_profile.user_id,
          assignee_profile.user_id,
          parent_requester_profile.user_id,
          parent_assignee_profile.user_id
        ) as user_id,
        task.assigned_agent_id
      from task as task
      left join user_profiles as requester_profile
        on requester_profile.id = task.created_by_user_profile_id
        and requester_profile.tenant_id = task.tenant_id
      left join user_profiles as assignee_profile
        on assignee_profile.id = task.assignee_user_profile_id
        and assignee_profile.tenant_id = task.tenant_id
      left join task as parent_task
        on parent_task.id = task.parent_task_id
        and parent_task.tenant_id = task.tenant_id
        and parent_task.deleted_at is null
      left join user_profiles as parent_requester_profile
        on parent_requester_profile.id = parent_task.created_by_user_profile_id
        and parent_requester_profile.tenant_id = task.tenant_id
      left join user_profiles as parent_assignee_profile
        on parent_assignee_profile.id = parent_task.assignee_user_profile_id
        and parent_assignee_profile.tenant_id = task.tenant_id
      where task.tenant_id = ${tenantId}
        and task.id = ${taskId}
      limit 1
    `.execute(this.db)

    const taskAuthority = taskOwnerResult.rows[0]
    if (!taskAuthority || taskAuthority.assigned_agent_id !== agentId) {
      throw new Error('Task does not belong to this tenant and AI employee.')
    }
    const systemUserId = taskAuthority.user_id ?? null
    const agentModelValue =
      typeof agentConfig?.model === 'string' && agentConfig.model.trim().length > 0
        ? agentConfig.model.trim()
        : null
    const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
      workload: 'agent.execution',
      userId: systemUserId,
      tenantId,
      legacyRuntimeKey: 'global.default',
      // An ownerless Task uses tenant + assigned employee authority, never a borrowed user.
      // Its model comes from the tenant's canonical default rather than a user/agent override.
      ...(systemUserId
        ? {
            overrideModel: explicitModel?.trim() || agentModelValue,
            overrideSource: 'agent_override' as const,
          }
        : { agentId, requestId: `task:${taskId}` }),
      maxTokens: agentConfig?.max_tokens ?? null,
    })

    return {
      source: runtime.source === 'settings_standard' ? 'settings_standard' : 'agent_model_config',
      user_id: runtime.user_id,
      provider: toAgentAIProvider(runtime.provider),
      provider_name: runtime.provider_name,
      model: runtime.model,
      apiKey: runtime.apiKey,
      baseURL: runtime.baseURL,
      maxTokens: runtime.maxTokens,
    }
  }

  async resolveAgentModelRuntimeForDispatch(input: {
    tenantId: string
    agentId: string
    dispatchId: string
    dispatch: { id: string; tenant_id: string; owner_employee_id: string }
  }): Promise<ResolvedAgentModelRuntime> {
    if (
      input.dispatch.id !== input.dispatchId ||
      input.dispatch.tenant_id !== input.tenantId ||
      input.dispatch.owner_employee_id !== input.agentId
    ) {
      throw new Error('Research dispatch does not belong to this tenant and AI employee.')
    }

    const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
      workload: 'agent.relationship_research',
      userId: null,
      tenantId: input.tenantId,
      agentId: input.agentId,
      requestId: `dispatch:${input.dispatchId}`,
      legacyRuntimeKey: 'canonical_agent.relationship_research',
    })

    return {
      source: runtime.source === 'settings_standard' ? 'settings_standard' : 'agent_model_config',
      user_id: runtime.user_id,
      provider: toAgentAIProvider(runtime.provider),
      provider_name: runtime.provider_name,
      model: runtime.model,
      apiKey: runtime.apiKey,
      baseURL: runtime.baseURL,
      maxTokens: runtime.maxTokens,
    }
  }

  async resolveAgentModelRuntimeForUser<TMode extends 'plaintext' | 'transport' = 'plaintext'>(
    tenantId: string,
    agentId: string,
    userId: string,
    explicitModel?: string | null,
    credentialMode?: TMode,
  ): Promise<ResolvedAgentModelRuntime<TMode>> {
    const agentConfig = await this.db
      .selectFrom('agent_model_config')
      .select(['model', 'max_tokens'])
      .where('agent_id', '=', agentId)
      .executeTakeFirst()

    const agentModelValue =
      typeof agentConfig?.model === 'string' && agentConfig.model.trim().length > 0
        ? agentConfig.model.trim()
        : null
    const { execution: runtime } = await persistentAIWorkloadResolver.resolve<'agent.execution', TMode>({
      workload: 'agent.execution',
      userId,
      tenantId,
      legacyRuntimeKey: 'global.default',
      overrideModel: explicitModel?.trim() || agentModelValue,
      overrideSource: 'agent_override',
      maxTokens: agentConfig?.max_tokens ?? null,
      credentialMode,
    })

    return {
      source: runtime.source === 'settings_standard' ? 'settings_standard' : 'agent_model_config',
      user_id: runtime.user_id,
      provider: toAgentAIProvider(runtime.provider),
      provider_name: runtime.provider_name,
      model: runtime.model,
      ...(runtime.selection_model ? { selection_model: runtime.selection_model } : {}),
      ...(runtime.selection_model
        ? { modelMaxOutputTokens: runtime.modelMaxOutputTokens ?? null }
        : {}),
      apiKey: runtime.apiKey,
      authMode: runtime.authMode,
      approvedEndpointMode: runtime.approvedEndpointMode,
      baseURL: runtime.baseURL,
      maxTokens: runtime.maxTokens,
    }
  }
}

export const agentRuntimeService = new AgentRuntimeService()
