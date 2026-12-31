/**
 * Tenant-scoped prompt governance.
 *
 * This service intentionally uses an explicit tenant argument even though its
 * Supabase client is privileged. Service-role access bypasses RLS, so every
 * query also carries a tenant predicate and every insert carries tenant_id.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { SARA_PERSONALITY_DEFAULT_PROMPT } from '@sara/contracts'
import { getSupabaseServiceClient } from '../lib/auth'

export const DEFAULT_SYSTEM_PROMPT = SARA_PERSONALITY_DEFAULT_PROMPT

export interface PromptProfile {
  id: string
  tenant_id: string
  name: string
  is_default: boolean
  created_at: string
  updated_at: string
}

export interface SystemPrompt {
  id: string
  tenant_id: string
  profile_id: string
  content: string
  version: number
  is_active: boolean
  created_at: string
  created_by: string | null
}

export interface AIMode {
  id: string
  tenant_id: string
  profile_id: string
  key: string
  label: string
  content: string | null
  sort_order: number
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface AIModeVersion {
  id: string
  tenant_id: string
  mode_id: string
  content: string
  version: number
  created_at: string
  created_by: string | null
}

export interface CreateProfileData {
  name: string
}

export interface UpdateProfileData {
  name?: string
}

export interface CreateSystemPromptData {
  profile_id?: string
  content: string
  created_by?: string | null
}

export interface CreateModeData {
  profile_id?: string
  key: string
  label: string
  content?: string
  sort_order?: number
  created_by?: string | null
}

export interface UpdateModeData {
  key?: string
  label?: string
  content?: string
  sort_order?: number
  is_active?: boolean
  updated_by?: string | null
}

export interface PromptTenantBootstrap {
  profile: PromptProfile
  system_prompt: SystemPrompt
  modes: AIMode[]
}

export class PromptNotFoundError extends Error {
  constructor(resource: string) {
    super(`${resource} not found`)
    this.name = 'PromptNotFoundError'
  }
}

export const DEFAULT_AI_MODES: ReadonlyArray<
  Readonly<Pick<CreateModeData, 'key' | 'label' | 'content' | 'sort_order'>>
> = [
  {
    key: 'standard',
    label: 'Standard Mode',
    content:
      'Balance creativity with practicality\nProvide actionable advice\nBe direct and efficient\nFocus on what matters most',
    sort_order: 0,
  },
  {
    key: 'brainstorm',
    label: 'Brainstorm Mode',
    content:
      'Generate multiple creative ideas and alternatives\nThink outside the box and explore unconventional approaches\nPresent ideas in structured lists',
    sort_order: 1,
  },
  {
    key: 'research',
    label: 'Research Mode',
    content:
      'Provide thorough, well-researched information\nPresent multiple perspectives\nIdentify knowledge gaps and uncertainties',
    sort_order: 2,
  },
  {
    key: 'structure',
    label: 'Structure Mode',
    content:
      'Organize information in clear hierarchies\nBreak complex ideas into components\nCreate actionable plans with clear steps',
    sort_order: 3,
  },
  {
    key: 'fact_check',
    label: 'Fact Check Mode',
    content:
      'Verify claims critically\nIdentify assumptions and potential biases\nFlag uncertain or contradictory information',
    sort_order: 4,
  },
]

type ClientFactory = () => SupabaseClient

function requireTenantId(tenantId: string): string {
  const normalized = tenantId?.trim()
  if (!normalized) {
    throw new Error('Explicit tenant ID is required for prompt governance')
  }
  return normalized
}

function isMissingRow(error: { code?: string } | null | undefined): boolean {
  return error?.code === 'PGRST116'
}

function isUniqueViolation(error: { code?: string } | null | undefined): boolean {
  return error?.code === '23505'
}

function persistenceError(action: string, error: { message?: string } | null | undefined): Error {
  return new Error(`Failed to ${action}${error?.message ? `: ${error.message}` : ''}`)
}

export class PromptService {
  constructor(private readonly clientFactory: ClientFactory = getSupabaseServiceClient) {}

  private client(): SupabaseClient {
    return this.clientFactory()
  }

  async getProfiles(tenantId: string): Promise<PromptProfile[]> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .select('*')
      .eq('tenant_id', tenant)
      .order('created_at', { ascending: true })

    if (error) throw persistenceError('fetch profiles', error)
    return (data || []) as PromptProfile[]
  }

  async getProfile(tenantId: string, id: string): Promise<PromptProfile | null> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('id', id)
      .single()

    if (isMissingRow(error)) return null
    if (error) throw persistenceError('fetch profile', error)
    return data as PromptProfile
  }

  async getDefaultProfile(tenantId: string): Promise<PromptProfile | null> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('is_default', true)
      .limit(1)

    if (error) throw persistenceError('fetch default profile', error)
    return data?.[0] ? (data[0] as PromptProfile) : null
  }

  async ensureDefaultProfile(tenantId: string): Promise<PromptProfile> {
    const tenant = requireTenantId(tenantId)
    const existing = await this.getDefaultProfile(tenant)
    if (existing) return existing

    const { data, error } = await this.client()
      .from('prompt_profiles')
      .insert({ tenant_id: tenant, name: 'Default', is_default: true })
      .select()
      .single()

    if (!error && data) return data as PromptProfile
    if (!isUniqueViolation(error)) throw persistenceError('create default profile', error)

    // Concurrent bootstrap lost the uniqueness race. Re-read only this tenant.
    const raced = await this.getDefaultProfile(tenant)
    if (!raced) throw persistenceError('resolve default profile after conflict', error)
    return raced
  }

  async createProfile(tenantId: string, input: CreateProfileData): Promise<PromptProfile> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .insert({ tenant_id: tenant, name: input.name, is_default: false })
      .select()
      .single()

    if (error) throw persistenceError('create profile', error)
    return data as PromptProfile
  }

  async updateProfile(
    tenantId: string,
    id: string,
    input: UpdateProfileData
  ): Promise<PromptProfile> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .update({ name: input.name, updated_at: new Date().toISOString() })
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select()
      .single()

    if (isMissingRow(error)) throw new PromptNotFoundError('Prompt profile')
    if (error) throw persistenceError('update profile', error)
    return data as PromptProfile
  }

  async deleteProfile(tenantId: string, id: string): Promise<void> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('prompt_profiles')
      .delete()
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select('id')

    if (error) throw persistenceError('delete profile', error)
    if (!data?.length) throw new PromptNotFoundError('Prompt profile')
  }

  private async resolveProfileIdForWrite(tenantId: string, profileId?: string): Promise<string> {
    const tenant = requireTenantId(tenantId)
    if (!profileId) return (await this.ensureDefaultProfile(tenant)).id

    const profile = await this.getProfile(tenant, profileId)
    if (!profile) throw new PromptNotFoundError('Prompt profile')
    return profile.id
  }

  private async resolveProfileIdForRead(
    tenantId: string,
    profileId?: string
  ): Promise<string | null> {
    const tenant = requireTenantId(tenantId)
    if (!profileId) return (await this.getDefaultProfile(tenant))?.id ?? null

    const profile = await this.getProfile(tenant, profileId)
    if (!profile) throw new PromptNotFoundError('Prompt profile')
    return profile.id
  }

  async getActiveSystemPrompt(tenantId: string, profileId?: string): Promise<SystemPrompt | null> {
    const tenant = requireTenantId(tenantId)
    const ownedProfileId = await this.resolveProfileIdForRead(tenant, profileId)
    if (!ownedProfileId) return null
    const { data, error } = await this.client()
      .from('system_prompts')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('profile_id', ownedProfileId)
      .eq('is_active', true)
      .order('version', { ascending: false })
      .limit(1)

    if (error) throw persistenceError('fetch active system prompt', error)
    return data?.[0] ? (data[0] as SystemPrompt) : null
  }

  async getSystemPrompts(tenantId: string, profileId?: string): Promise<SystemPrompt[]> {
    const tenant = requireTenantId(tenantId)
    const ownedProfileId = await this.resolveProfileIdForRead(tenant, profileId)
    if (!ownedProfileId) return []
    const { data, error } = await this.client()
      .from('system_prompts')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('profile_id', ownedProfileId)
      .order('version', { ascending: false })

    if (error) throw persistenceError('fetch system prompts', error)
    return (data || []) as SystemPrompt[]
  }

  async createSystemPrompt(tenantId: string, input: CreateSystemPromptData): Promise<SystemPrompt> {
    const tenant = requireTenantId(tenantId)
    const profileId = await this.resolveProfileIdForWrite(tenant, input.profile_id)
    const { data: existingPrompts, error: versionError } = await this.client()
      .from('system_prompts')
      .select('version')
      .eq('tenant_id', tenant)
      .eq('profile_id', profileId)
      .order('version', { ascending: false })
      .limit(1)

    if (versionError) throw persistenceError('resolve system prompt version', versionError)
    const nextVersion = existingPrompts?.length ? Number(existingPrompts[0].version) + 1 : 1

    const { error: deactivateError } = await this.client()
      .from('system_prompts')
      .update({ is_active: false })
      .eq('tenant_id', tenant)
      .eq('profile_id', profileId)

    if (deactivateError) throw persistenceError('deactivate system prompts', deactivateError)

    const { data, error } = await this.client()
      .from('system_prompts')
      .insert({
        tenant_id: tenant,
        profile_id: profileId,
        content: input.content,
        version: nextVersion,
        is_active: true,
        created_by: input.created_by ?? null,
      })
      .select()
      .single()

    if (error) throw persistenceError('create system prompt', error)
    return data as SystemPrompt
  }

  async updateSystemPrompt(tenantId: string, id: string, content: string): Promise<SystemPrompt> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('system_prompts')
      .update({ content })
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select()
      .single()

    if (isMissingRow(error)) throw new PromptNotFoundError('System prompt')
    if (error) throw persistenceError('update system prompt', error)
    return data as SystemPrompt
  }

  async activateSystemPrompt(tenantId: string, id: string): Promise<SystemPrompt> {
    const tenant = requireTenantId(tenantId)
    const { data: prompt, error: lookupError } = await this.client()
      .from('system_prompts')
      .select('profile_id')
      .eq('tenant_id', tenant)
      .eq('id', id)
      .single()

    if (isMissingRow(lookupError)) throw new PromptNotFoundError('System prompt')
    if (lookupError) throw persistenceError('fetch system prompt', lookupError)
    if (!prompt) throw new PromptNotFoundError('System prompt')

    const { error: deactivateError } = await this.client()
      .from('system_prompts')
      .update({ is_active: false })
      .eq('tenant_id', tenant)
      .eq('profile_id', prompt.profile_id)

    if (deactivateError) throw persistenceError('deactivate system prompts', deactivateError)

    const { data, error } = await this.client()
      .from('system_prompts')
      .update({ is_active: true })
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select()
      .single()

    if (isMissingRow(error)) throw new PromptNotFoundError('System prompt')
    if (error) throw persistenceError('activate system prompt', error)
    return data as SystemPrompt
  }

  async deleteSystemPrompt(tenantId: string, id: string): Promise<void> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('system_prompts')
      .delete()
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select('id')

    if (error) throw persistenceError('delete system prompt', error)
    if (!data?.length) throw new PromptNotFoundError('System prompt')
  }

  async getAIModes(tenantId: string, profileId?: string): Promise<AIMode[]> {
    const tenant = requireTenantId(tenantId)
    const ownedProfileId = await this.resolveProfileIdForRead(tenant, profileId)
    if (!ownedProfileId) return []
    const { data, error } = await this.client()
      .from('ai_modes')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('profile_id', ownedProfileId)
      .order('sort_order', { ascending: true })

    if (error) throw persistenceError('fetch AI modes', error)
    return (data || []) as AIMode[]
  }

  async getAIMode(tenantId: string, id: string): Promise<AIMode | null> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('ai_modes')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('id', id)
      .single()

    if (isMissingRow(error)) return null
    if (error) throw persistenceError('fetch AI mode', error)
    return data as AIMode
  }

  async getAIModeByKey(tenantId: string, key: string, profileId?: string): Promise<AIMode | null> {
    const tenant = requireTenantId(tenantId)
    const ownedProfileId = await this.resolveProfileIdForRead(tenant, profileId)
    if (!ownedProfileId) return null
    const { data, error } = await this.client()
      .from('ai_modes')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('profile_id', ownedProfileId)
      .eq('key', key)
      .eq('is_active', true)
      .limit(1)

    if (error) throw persistenceError('fetch AI mode by key', error)
    return data?.[0] ? (data[0] as AIMode) : null
  }

  async createAIMode(tenantId: string, input: CreateModeData): Promise<AIMode> {
    const tenant = requireTenantId(tenantId)
    const profileId = await this.resolveProfileIdForWrite(tenant, input.profile_id)
    let sortOrder = input.sort_order ?? 0
    if (input.sort_order === undefined) {
      const { data: existingModes, error: sortError } = await this.client()
        .from('ai_modes')
        .select('sort_order')
        .eq('tenant_id', tenant)
        .eq('profile_id', profileId)
        .order('sort_order', { ascending: false })
        .limit(1)

      if (sortError) throw persistenceError('resolve AI mode sort order', sortError)
      sortOrder = existingModes?.length ? Number(existingModes[0].sort_order) + 1 : 0
    }

    const { data, error } = await this.client()
      .from('ai_modes')
      .insert({
        tenant_id: tenant,
        profile_id: profileId,
        key: input.key,
        label: input.label,
        content: input.content ?? null,
        sort_order: sortOrder,
        is_active: true,
      })
      .select()
      .single()

    if (error) throw persistenceError('create AI mode', error)
    const mode = data as AIMode
    if (input.content) {
      await this.createAIModeVersion(tenant, mode.id, input.content, input.created_by)
    }
    return mode
  }

  async updateAIMode(tenantId: string, id: string, input: UpdateModeData): Promise<AIMode> {
    const tenant = requireTenantId(tenantId)
    const currentMode = await this.getAIMode(tenant, id)
    if (!currentMode) throw new PromptNotFoundError('AI mode')
    const contentChanged = input.content !== undefined && input.content !== currentMode.content

    const { data, error } = await this.client()
      .from('ai_modes')
      .update({
        key: input.key,
        label: input.label,
        content: input.content,
        sort_order: input.sort_order,
        is_active: input.is_active,
        updated_at: new Date().toISOString(),
      })
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select()
      .single()

    if (isMissingRow(error)) throw new PromptNotFoundError('AI mode')
    if (error) throw persistenceError('update AI mode', error)
    const mode = data as AIMode
    if (contentChanged && input.content) {
      await this.createAIModeVersion(tenant, id, input.content, input.updated_by)
    }
    return mode
  }

  async deleteAIMode(tenantId: string, id: string): Promise<void> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('ai_modes')
      .update({ is_active: false })
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select('id')

    if (error) throw persistenceError('delete AI mode', error)
    if (!data?.length) throw new PromptNotFoundError('AI mode')
  }

  async permanentlyDeleteAIMode(tenantId: string, id: string): Promise<void> {
    const tenant = requireTenantId(tenantId)
    const { data, error } = await this.client()
      .from('ai_modes')
      .delete()
      .eq('tenant_id', tenant)
      .eq('id', id)
      .select('id')

    if (error) throw persistenceError('permanently delete AI mode', error)
    if (!data?.length) throw new PromptNotFoundError('AI mode')
  }

  async getAIModeVersions(tenantId: string, modeId: string): Promise<AIModeVersion[]> {
    const tenant = requireTenantId(tenantId)
    const mode = await this.getAIMode(tenant, modeId)
    if (!mode) throw new PromptNotFoundError('AI mode')
    const { data, error } = await this.client()
      .from('ai_mode_versions')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('mode_id', modeId)
      .order('version', { ascending: false })

    if (error) throw persistenceError('fetch AI mode versions', error)
    return (data || []) as AIModeVersion[]
  }

  async createAIModeVersion(
    tenantId: string,
    modeId: string,
    content: string,
    createdBy?: string | null
  ): Promise<AIModeVersion> {
    const tenant = requireTenantId(tenantId)
    const mode = await this.getAIMode(tenant, modeId)
    if (!mode) throw new PromptNotFoundError('AI mode')
    const { data: existingVersions, error: versionError } = await this.client()
      .from('ai_mode_versions')
      .select('version')
      .eq('tenant_id', tenant)
      .eq('mode_id', modeId)
      .order('version', { ascending: false })
      .limit(1)

    if (versionError) throw persistenceError('resolve AI mode version', versionError)
    const nextVersion = existingVersions?.length ? Number(existingVersions[0].version) + 1 : 1
    const { data, error } = await this.client()
      .from('ai_mode_versions')
      .insert({
        tenant_id: tenant,
        mode_id: modeId,
        content,
        version: nextVersion,
        created_by: createdBy ?? null,
      })
      .select()
      .single()

    if (error) throw persistenceError('create AI mode version', error)
    return data as AIModeVersion
  }

  async bootstrapTenant(tenantId: string, actorId?: string | null): Promise<PromptTenantBootstrap> {
    const tenant = requireTenantId(tenantId)
    const profile = await this.ensureDefaultProfile(tenant)
    let systemPrompt = await this.getActiveSystemPrompt(tenant, profile.id)
    if (!systemPrompt) {
      try {
        systemPrompt = await this.createSystemPrompt(tenant, {
          profile_id: profile.id,
          content: DEFAULT_SYSTEM_PROMPT,
          created_by: actorId,
        })
      } catch (error) {
        // The unique tenant/profile/version constraints make concurrent bootstrap
        // safe. The loser re-reads tenant-owned state instead of guessing ownership.
        systemPrompt = await this.getActiveSystemPrompt(tenant, profile.id)
        if (!systemPrompt) throw error
      }
    }

    for (const defaultMode of DEFAULT_AI_MODES) {
      const existing = await this.getAIModeByKey(tenant, defaultMode.key, profile.id)
      if (existing) continue
      try {
        await this.createAIMode(tenant, {
          ...defaultMode,
          profile_id: profile.id,
          created_by: actorId,
        })
      } catch (error) {
        const raced = await this.getAIModeByKey(tenant, defaultMode.key, profile.id)
        if (!raced) throw error
      }
    }

    return {
      profile,
      system_prompt: systemPrompt,
      modes: await this.getAIModes(tenant, profile.id),
    }
  }
}

let promptServiceInstance: PromptService | null = null

export function getPromptService(): PromptService {
  if (!promptServiceInstance) promptServiceInstance = new PromptService()
  return promptServiceInstance
}
