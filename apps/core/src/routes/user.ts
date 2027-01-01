import { resolveChatToolSurface } from '../ai-employees/canonical/tools/surfaces/resolver'
import { MIN_MAIN_MODEL_RESPONSE_MAX_BYTES, MAX_MAIN_MODEL_RESPONSE_MAX_BYTES, mainModelResponseMaxBytes } from '../ai-runtime/gateway/mainModelResponseLimits'
/**
 * User Settings Routes
 *
 * Provides user profile and preferences endpoints:
 * - GET /api/user/profile - Get user profile
 * - PATCH /api/user/profile - Update user profile
 * - GET /api/user/preferences - Get user preferences
 * - PATCH /api/user/preferences - Update user preferences
 * - POST /api/user/avatar - Upload avatar image
 * - GET /api/user/sessions - Get active sessions
 * - DELETE /api/user/sessions?which= - Sign out all other devices, or end automatic accesses
 * - DELETE /api/user/sessions/:id - Sign out one device
 * - GET /api/user/api-keys - Get API keys
 * - POST /api/user/api-keys - Add API key
 * - DELETE /api/user/api-keys/:id - Delete API key
 * - POST /api/user/api-keys/:id/test - Test API key
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import '@fastify/multipart'
import '@fastify/rate-limit'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import sharp from 'sharp'
import { assertProviderEgressEnvironmentAllowed } from '../services/providerEgress'
import { FOSS_CUSTOM_PROVIDER_TYPE } from '../services/FossLocalProviderPolicy'
import { normalizeDensity } from '@sara/contracts'
import { automationService } from '../services/AutomationService'
import { saveUserWritablePreferences } from '../onboarding/onboardingPreferenceBoundary'
import { changeOwnPassword, getSupabaseServiceClient } from '../lib/auth'
import { endOwnSignIns, listOwnSignIns, type SignInChoice } from '../services/OwnSignIns'
import { signInSessions } from '../services/SignInSessions'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceAiRuntimeManage,
  requireWorkspaceAiRuntimeRead,
  requireWorkspaceIntegrationCredentials,
} from '../middleware/settingsCapabilities'
import {
  testApiKey,
  getSupportedProviders,
  discoverTenantKeyModels,
  listTenantCatalogModels,
  detectProviderName,
  modelCapabilityProviderForKey,
  modelDiscoveryFailure,
  type AIProvider,
} from '../services/ApiKeyService'
import {
  InvalidProviderNameError,
  isReservedProviderName,
  ReservedProviderNameError,
  TenantApiKeyNameConflictError,
  tenantApiKeyService,
} from '../services/TenantApiKeyService'
import { tenantSettingsService, TenantSettingMutationError } from '../services/TenantSettingsService'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../settings/paretoRegistry'
import { resolveChatMemoryPassFlags, type ChatMemoryPassFlags } from '../services/chat/memory-pass/ChatMemoryPassTrigger'
import {
  createExportRequest,
  getExportRequest,
  getExportRequests,
} from '../services/DataExportService'
import {
  createDeletionRequest,
  getDeletionRequest,
  cancelDeletionRequest,
} from '../services/AccountDeletionService'
import {
  aiModelRuntimeResolver,
  normalizeChatModelActivations,
  normalizeHiddenChatModels,
  type HiddenChatModel,
  normalizeAIModelCandidate,
  type ChatModelActivation,
} from '../services/AIModelRuntimeResolver'
import { avatarStorageService } from '../services/AvatarStorageService'
import { listModelCapabilities } from '../services/ModelCapabilityService'
import {
  getCapabilityByModel,
  getProviderGroup,
  getProviderModelCapability,
  listProviderCapabilityGroups,
  normalizeProviderKey,
  parseChatModelSelection,
} from '../ai-runtime/capabilities'
import {
  validateApprovedAIRuntimeModelChoices,
  type ApprovedModelChoiceError,
} from '../ai-runtime/capabilities/settingsModelPolicy'
import { RuntimeProfileService, RuntimeProfileValidationError } from '../ai-runtime/profiles'
import { AIBudgetExceededError } from '../ai-runtime/usage/budget'
import {
  ProviderDiscoveryBusyError,
  withProviderDiscoverySlot,
} from '../services/ProviderDiscoveryLimiter'

/**
 * Update profile schema
 */
const protectedAvatarUrlSchema = z
  .union([
    z.string().url(),
    z.string().regex(/^\/avatar\/(?:user|contact|agent)\/[0-9a-fA-F-]{36}(?:\?v=\d+)?$/),
  ])
  .refine((value) => !value.includes('/storage/v1/object/public/avatars/'), {
    message: 'Public avatar storage URLs are not allowed',
  })

const updateProfileSchema = z.object({
  full_name: z.string().max(255).refine(value => value.trim().length > 0, {
    message: 'Full name must not be blank',
  }).optional(),
  first_name: z.string().max(255).nullable().optional(),
  last_name: z.string().max(255).nullable().optional(),
  gender: z.string().max(50).nullable().optional(),
  title_before: z.string().max(200).nullable().optional(),
  title_after: z.string().max(200).nullable().optional(),
  birthday: z.string().max(50).nullable().optional(),
  secondary_languages: z.array(z.string().max(100)).max(20).optional(),
  base_communication_tone: z.string().max(100).nullable().optional(),
  core_competencies: z.array(z.string().max(200)).max(50).optional(),
  key_achievements: z.string().max(5000).nullable().optional(),
  personal_mission_statement: z.string().max(5000).nullable().optional(),
  public_bio_short: z.string().max(2000).nullable().optional(),
  public_bio_long: z.string().max(10000).nullable().optional(),
  public_speaking_media_presence: z.boolean().optional(),
  personal_website: z.string().max(500).nullable().optional(),
  linkedin_profile_url: z.string().max(500).nullable().optional(),
  other_personal_links: z.array(z.string().max(500)).max(50).optional(),
  default_signature_template: z.string().max(2000).nullable().optional(),
  paragraph_spacing: z.enum(['none', 'small', 'large']).optional(),
  personal_values: z.array(z.string().max(200)).max(50).optional(),
  long_term_vision: z.string().max(10000).nullable().optional(),
  personal_risk_tolerance: z.string().max(50).nullable().optional(),
  global_ai_autonomy_preference: z.string().max(50).nullable().optional(),
  display_name: z.string().max(255).nullable().optional(),
  avatar_url: protectedAvatarUrlSchema.nullable().optional(),
  bio: z.string().max(5000).nullable().optional(),
  timezone: z.string().max(100).optional(),
  language: z.string().max(10).optional(),
})

/**
 * Update preferences schema
 */
const updatePreferencesSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  density: z.enum(['comfortable', 'compact']).optional(),
  ui_locale: z.enum(['en', 'de']).optional(),
  email_notifications_enabled: z.boolean().optional(),
  push_notifications_enabled: z.boolean().optional(),
  notification_frequency: z.enum(['immediate', 'hourly', 'daily']).optional(),
  default_view: z.string().max(50).nullable().optional(),
  auto_archive_completed_tasks: z.boolean().optional(),
  task_reminder_hours: z.number().int().min(0).max(168).optional(),
  week_start_day: z.string().max(10).optional(),
  show_weekends: z.boolean().optional(),
  default_model: z.string().max(500).optional(),
  additional_preferences: z.record(z.string(), z.any()).optional(),
})

const aiRuntimeSettingsSchema = z.object({
  chat_tool_surface: z.enum(['classic', 'two_rail']).optional(),
  main_model_response_max_bytes: z.number().int().min(MIN_MAIN_MODEL_RESPONSE_MAX_BYTES).max(MAX_MAIN_MODEL_RESPONSE_MAX_BYTES).nullable().optional(),
  default_model: z.string().max(500).nullable().optional(),
  /** Optional second model, tried once when the primary model's call fails terminally.
   *  `null`/omitted means a failed turn stays failed. */
  fallback_model: z.string().max(500).nullable().optional(),
  /** Optional second model for auxiliary/background work, tried once when the auxiliary model's
   *  call fails terminally. Separate from `fallback_model` on purpose: the auxiliary tier has its
   *  own failure domain. `null`/omitted means auxiliary work has no failover. */
  auxiliary_fallback_model: z.string().max(500).nullable().optional(),
  knowledge_generation_temperature: z.number().min(0).max(1).nullable().optional(),
  knowledge_generation_max_tokens: z.number().int().min(256).max(16384).nullable().optional(),
  knowledge_generation_enabled: z.boolean().optional(),
  knowledge_embeddings_enabled: z.boolean().optional(),
  default_embedding_processing_mode: z.enum(['batch', 'single']).optional(),
  knowledge_embedding_provider_name: z.string().max(100).nullable().optional(),
  knowledge_embedding_model: z.string().max(200).nullable().optional(),
})

const aiRuntimePatchSchema = aiRuntimeSettingsSchema.extend({
  memory_pass: z.object({
    enabled: z.boolean(),
    dry_run: z.boolean(),
    catalog_variant: z.boolean(),
  }).strict().optional(),
  memory_pass_expected_revision: z.number().int().nonnegative().optional(),
  chat_model_activation: z.object({
    credential_id: z.string().uuid(),
    model: z.string().trim().min(1).max(500),
    enabled: z.boolean(),
  }).strict().optional(),
})

const aiProviderSchema = z.enum(['openai', 'openrouter', 'anthropic', 'cohere', 'typesafe'])
const supportedAiProviderTypes = ['openai', 'openrouter', 'anthropic', 'cohere', 'typesafe'] as const

type AIRuntimeSettings = z.infer<typeof aiRuntimeSettingsSchema>

function routineProfileSettings(value: unknown): string {
  const record = (input: unknown): Record<string, unknown> =>
    input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const profile = record(record(value).profile)
  const hours = record(profile.working_hours)
  const holidays = record(profile.holidays)
  // Preserve the difference between timezone-derived holidays and an explicit empty selection.
  const sorted = (input: unknown) => Array.isArray(input) ? [...input].sort() : null
  return JSON.stringify({ days: sorted(hours.days), regions: sorted(holidays.regions) })
}

function defaultUserProfile(user: {
  id: string
  email?: string | null
  tenant_id?: string | null
}): Record<string, unknown> {
  const fallbackName = user.email?.split('@')[0] || 'User'
  return {
    id: user.id,
    user_id: user.id,
    email: user.email || `${user.id}@user.local`,
    full_name: fallbackName,
    tenant_id: user.tenant_id || null,
    display_name: fallbackName,
    timezone: 'UTC',
    language: 'en',
    paragraph_spacing: 'small',
  }
}

export class UserAvatarProfileError extends Error {
  readonly statusCode = 409

  constructor(
    readonly code: 'USER_AVATAR_PROFILE_UNAVAILABLE' | 'USER_AVATAR_PROFILE_WRITE_CONFLICT',
    message: string,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'UserAvatarProfileError'
  }
}

async function ensureCanonicalUserProfile(
  user: Parameters<typeof defaultUserProfile>[0],
  activeTenantId: string
): Promise<{ id: string; tenantId: string }> {
  const supabase = getSupabaseServiceClient()
  const profileDefaults = defaultUserProfile({ ...user, tenant_id: activeTenantId })
  const { error: ensureError } = await supabase.from('user_profiles').upsert(
    {
      ...profileDefaults,
      updated_at: new Date().toISOString(),
    },
    {
      onConflict: 'id',
      ignoreDuplicates: true,
    }
  )

  if (ensureError) {
    throw new Error(`Failed to ensure user profile: ${ensureError.message}`)
  }

  const { data: canonicalProfile, error: verifyError } = await supabase
    .from('user_profiles')
    .select('id, tenant_id')
    .eq('id', user.id)
    .eq('user_id', user.id)
    .maybeSingle()

  if (verifyError) {
    throw new Error(`Failed to verify user profile: ${verifyError.message}`)
  }
  if (!canonicalProfile?.tenant_id) {
    throw new UserAvatarProfileError(
      'USER_AVATAR_PROFILE_UNAVAILABLE',
      'Your canonical profile could not be created or loaded.',
      false
    )
  }

  return { id: canonicalProfile.id, tenantId: canonicalProfile.tenant_id }
}

function defaultUserPreferences(userId: string): Record<string, unknown> {
  return {
    user_id: userId,
    theme: 'system',
    density: 'comfortable',
    ui_locale: 'en',
    email_notifications_enabled: true,
    push_notifications_enabled: false,
    notification_frequency: 'immediate',
    auto_archive_completed_tasks: true,
    task_reminder_hours: 24,
    week_start_day: 'monday',
    show_weekends: true,
  }
}

function normalizeUserPreferencesResponse(
  preferences: Record<string, unknown>
): Record<string, unknown> {
  return {
    ...preferences,
    density: normalizeDensity(preferences.density),
  }
}

function sendApprovedModelChoiceError(reply: FastifyReply, error: ApprovedModelChoiceError) {
  return reply.status(400).send(error)
}

async function validateTenantCatalogModelChoices(
  tenantId: string,
  value: AIRuntimeSettings
): Promise<ApprovedModelChoiceError | null> {
  const fields = [
    'default_model',
    'fallback_model',
    'auxiliary_fallback_model',
  ] as const
  const selected = fields.flatMap((field) => {
    const model = value[field]?.trim()
    return model && parseChatModelSelection(model) ? [{ field, model }] : []
  })
  if (!selected.length) return null
  const catalog = await listTenantCatalogModels({ tenantId })
  for (const choice of selected) {
    if (!catalog.some((model) => model.selection_model === choice.model && model.chat_available)) {
      return {
        code: 'MODEL_NOT_APPROVED',
        field: choice.field,
        message: `Model "${choice.model}" is no longer available for an active workspace credential.`,
      }
    }
  }
  return null
}

function normalizeAiRuntimeSettings(
  value: unknown,
  defaultModel: string | null
): Required<
  Omit<
    AIRuntimeSettings,
    | 'default_model'
    | 'fallback_model'
    | 'auxiliary_fallback_model'
    | 'knowledge_embedding_provider_name'
    | 'knowledge_embedding_model'
  >
> & {
  default_model: string | null
  fallback_model: string | null
  auxiliary_fallback_model: string | null
  knowledge_embedding_provider_name: string | null
  knowledge_embedding_model: string | null
  chat_models: ChatModelActivation[]
  chat_models_hidden: HiddenChatModel[]
} {
  const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const parsed = aiRuntimeSettingsSchema.partial().safeParse({
    fallback_model: typeof input.fallback_model === 'string' ? input.fallback_model : null,
    auxiliary_fallback_model:
      typeof input.auxiliary_fallback_model === 'string' ? input.auxiliary_fallback_model : null,
    knowledge_generation_temperature:
      typeof input.knowledge_generation_temperature === 'number'
        ? input.knowledge_generation_temperature
        : null,
    knowledge_generation_max_tokens:
      typeof input.knowledge_generation_max_tokens === 'number'
        ? input.knowledge_generation_max_tokens
        : null,
    knowledge_generation_enabled:
      typeof input.knowledge_generation_enabled === 'boolean'
        ? input.knowledge_generation_enabled
        : undefined,
    knowledge_embeddings_enabled:
      typeof input.knowledge_embeddings_enabled === 'boolean'
        ? input.knowledge_embeddings_enabled
        : undefined,
    default_embedding_processing_mode:
      input.default_embedding_processing_mode === 'single' ? 'single' : 'batch',
    knowledge_embedding_provider_name:
      typeof input.knowledge_embedding_provider_name === 'string'
        ? input.knowledge_embedding_provider_name
        : null,
    knowledge_embedding_model:
      typeof input.knowledge_embedding_model === 'string' ? input.knowledge_embedding_model : null,
  })

  const data = parsed.success ? parsed.data : {}

  return {
    chat_tool_surface: resolveChatToolSurface(input.chat_tool_surface),
    main_model_response_max_bytes: mainModelResponseMaxBytes(input.main_model_response_max_bytes),
    // Read from the runtime profile; a stored copy here would be a second default model.
    default_model: normalizeAIModelCandidate(defaultModel),
    fallback_model:
      typeof data.fallback_model === 'string' && data.fallback_model.trim().length > 0
        ? normalizeAIModelCandidate(data.fallback_model)
        : null,
    auxiliary_fallback_model:
      typeof data.auxiliary_fallback_model === 'string' &&
      data.auxiliary_fallback_model.trim().length > 0
        ? normalizeAIModelCandidate(data.auxiliary_fallback_model)
        : null,
    knowledge_generation_temperature:
      typeof data.knowledge_generation_temperature === 'number'
        ? data.knowledge_generation_temperature
        : 0.2,
    knowledge_generation_max_tokens:
      typeof data.knowledge_generation_max_tokens === 'number'
        ? data.knowledge_generation_max_tokens
        : 2048,
    knowledge_generation_enabled:
      typeof data.knowledge_generation_enabled === 'boolean'
        ? data.knowledge_generation_enabled
        : true,
    knowledge_embeddings_enabled:
      typeof data.knowledge_embeddings_enabled === 'boolean'
        ? data.knowledge_embeddings_enabled
        : true,
    default_embedding_processing_mode:
      data.default_embedding_processing_mode === 'single' ? 'single' : 'batch',
    knowledge_embedding_provider_name:
      typeof data.knowledge_embedding_provider_name === 'string' &&
      data.knowledge_embedding_provider_name.trim().length > 0
        ? data.knowledge_embedding_provider_name.trim()
        : null,
    knowledge_embedding_model:
      typeof data.knowledge_embedding_model === 'string' &&
      data.knowledge_embedding_model.trim().length > 0
        ? data.knowledge_embedding_model.trim()
        : null,
    chat_models: normalizeChatModelActivations(input.chat_models),
    chat_models_hidden: normalizeHiddenChatModels(input.chat_models_hidden),
  }
}

/** The workspace default model. Its only source is the `global.default` runtime profile. */
async function readWorkspaceDefaultModel(tenantId: string, userId: string): Promise<string | null> {
  return aiModelRuntimeResolver.getStandardModel(userId, tenantId).catch(() => null)
}

export async function syncDefaultRuntimeProfileFromSettings(input: {
  tenantId: string | undefined
  defaultModel: string | null
  log: FastifyInstance['log']
}): Promise<Array<{ code: string; message: string }>> {
  const warnings: Array<{ code: string; message: string }> = []
  if (!input.tenantId || !input.defaultModel) {
    return warnings
  }

  const capability = getCapabilityByModel(input.defaultModel)
  if (!capability) {
    input.log.error(
      {
        tenantId: input.tenantId,
        profileKey: 'default.fast_chat',
        attemptedModel: input.defaultModel,
        errorCode: 'MODEL_NOT_IN_CAPABILITY_REGISTRY',
      },
      'Failed to sync default.fast_chat runtime profile'
    )
    warnings.push({
      code: 'MODEL_NOT_IN_CAPABILITY_REGISTRY',
      message:
        'The legacy default model was saved, but no runtime profile was updated because the model is not in the provider capability registry yet.',
    })
    return warnings
  }

  try {
    const service = new RuntimeProfileService()
    await service.ensureTenantDefaults(input.tenantId)
    const profile = await service.getProfileByKey(input.tenantId, 'default.fast_chat')
    if (!profile) {
      return warnings
    }

    await service.updateProfile(input.tenantId, profile.id, {
      model: capability.model,
      provider: capability.provider,
      protocol: capability.protocol,
    })
  } catch (error) {
    if (error instanceof RuntimeProfileValidationError) {
      input.log.error(
        {
          tenantId: input.tenantId,
          profileKey: 'default.fast_chat',
          attemptedModel: input.defaultModel,
          errorCode: 'RUNTIME_PROFILE_VALIDATION_FAILED',
        },
        'Failed to sync default.fast_chat runtime profile'
      )
      warnings.push({
        code: 'RUNTIME_PROFILE_VALIDATION_FAILED',
        message: error.message,
      })
    } else {
      input.log.error(
        {
          tenantId: input.tenantId,
          profileKey: 'default.fast_chat',
          attemptedModel: input.defaultModel,
          errorCode: 'RUNTIME_PROFILE_SYNC_FAILED',
        },
        'Failed to sync default.fast_chat runtime profile'
      )
      warnings.push({
        code: 'RUNTIME_PROFILE_SYNC_FAILED',
        message: 'Legacy runtime setting was saved, but runtime profile sync failed.',
      })
    }
  }

  return warnings
}

type AvatarCropHint = {
  zoom?: number
  offset_x?: number
  offset_y?: number
}

type UserAvatarCandidate = {
  id: string
  image_url: string
  source: 'gravatar' | 'duckduckgo'
  label: string
  confidence: number
  query?: string
  source_page_url?: string | null
}

function normalizeHttpsImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const input = value.trim()
  if (!input) return null
  try {
    const parsed = new URL(input)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.protocol === 'http:') parsed.protocol = 'https:'
    if (/(^|\.)media\.licdn\.com$/i.test(parsed.hostname)) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function topBiasedSquareCrop(width: number, height: number) {
  const side = Math.min(width, height)
  const left = Math.max(0, Math.floor((width - side) / 2))
  const centeredTop = Math.max(0, Math.floor((height - side) / 2))
  const topBias = height > width ? Math.floor((height - side) * 0.2) : centeredTop
  const top = Math.max(0, Math.min(height - side, topBias))
  return { left, top, side }
}

function userAdjustedSquareCrop(
  width: number,
  height: number,
  hint: AvatarCropHint
): { left: number; top: number; side: number } {
  const minSide = Math.min(width, height)
  const rawZoom = typeof hint.zoom === 'number' ? hint.zoom : 1
  const zoom = clampNumber(rawZoom, 1, 2.5)
  const side = Math.max(1, Math.floor(minSide / zoom))

  const maxLeft = Math.max(0, width - side)
  const maxTop = Math.max(0, height - side)
  const baseLeft = maxLeft / 2
  const baseTop = maxTop > 0 ? maxTop * 0.2 : 0

  const offsetX = clampNumber(typeof hint.offset_x === 'number' ? hint.offset_x : 0, -100, 100)
  const offsetY = clampNumber(typeof hint.offset_y === 'number' ? hint.offset_y : 0, -100, 100)

  const left = Math.round(clampNumber(baseLeft + (offsetX / 100) * (maxLeft / 2), 0, maxLeft))
  const top = Math.round(clampNumber(baseTop + (offsetY / 100) * (maxTop / 2), 0, maxTop))

  return { left, top, side }
}

export async function processAvatarTo256Webp(input: Buffer, hint?: AvatarCropHint): Promise<Buffer> {
  const image = sharp(input, { failOn: 'none' }).rotate()
  const metadata = await image.metadata()
  const width = metadata.width || 0
  const height = metadata.height || 0

  if (!width || !height) {
    throw new Error('Unsupported or unreadable image')
  }

  const crop =
    hint && Object.keys(hint).length > 0
      ? userAdjustedSquareCrop(width, height, hint)
      : topBiasedSquareCrop(width, height)

  return image
    .extract({
      left: crop.left,
      top: crop.top,
      width: crop.side,
      height: crop.side,
    })
    .resize(256, 256, { fit: 'cover' })
    .webp({ quality: 82, effort: 5 })
    .toBuffer()
}

export async function storeCanonicalUserAvatar(
  user: Parameters<typeof defaultUserProfile>[0],
  tenantId: string,
  bytes: Buffer,
  contentType: string,
) {
  const profile = await ensureCanonicalUserProfile(user, tenantId)
  const avatar = await avatarStorageService.storeAvatar({
    kind: 'user', tenantId: profile.tenantId, subjectId: user.id, bytes, contentType,
  })
  const referenceUpdated = await avatarStorageService.setUserAvatarReference({
    actorUserId: user.id, profileId: profile.id, profileTenantId: profile.tenantId, userId: user.id, avatar,
  })
  if (!referenceUpdated) {
    throw new UserAvatarProfileError(
      'USER_AVATAR_PROFILE_WRITE_CONFLICT',
      'Your avatar was uploaded but the canonical profile changed before it could be saved. Please retry.',
      true
    )
  }
  return avatar
}

async function fetchImageBufferFromUrl(url: string): Promise<Buffer> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12_000)

  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    })

    if (!response.ok) {
      throw new Error(`Failed to download image (${response.status})`)
    }

    const contentType = String(response.headers.get('content-type') || '').toLowerCase()
    if (!contentType.startsWith('image/')) {
      throw new Error('URL does not point to an image')
    }

    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length <= 0) throw new Error('Downloaded image is empty')
    if (bytes.length > 12 * 1024 * 1024) throw new Error('Image too large. Maximum size is 12MB')
    return bytes
  } finally {
    clearTimeout(timeout)
  }
}

export async function searchDuckDuckGoImages(
  query: string,
  limit: number
): Promise<UserAvatarCandidate[]> {
  assertProviderEgressEnvironmentAllowed()
  const encodedQuery = encodeURIComponent(query)
  const htmlResponse = await fetch(`https://duckduckgo.com/?q=${encodedQuery}`, {
    method: 'GET',
    headers: { Accept: 'text/html' },
  })
  if (!htmlResponse.ok) return []

  const html = await htmlResponse.text()
  const vqdMatch = html.match(/vqd="([^"]+)"/)
  if (!vqdMatch?.[1]) return []

  const vqd = encodeURIComponent(vqdMatch[1])
  const imageResponse = await fetch(
    `https://duckduckgo.com/i.js?l=wt-wt&o=json&q=${encodedQuery}&vqd=${vqd}&f=,,,,&p=1`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript,*/*;q=0.01',
        Referer: 'https://duckduckgo.com/',
      },
    }
  )
  if (!imageResponse.ok) return []

  const payload = (await imageResponse.json().catch(() => null)) as {
    results?: Array<{
      image?: string
      title?: string
      url?: string
      width?: number
      height?: number
    }>
  } | null

  const rows = (payload?.results || []).slice(0, Math.max(1, limit))
  return rows
    .map((row) => ({
      row,
      normalized: normalizeHttpsImageUrl(row.image),
    }))
    .filter((entry) => Boolean(entry.normalized))
    .map((entry, index) => {
      const width = Number(entry.row.width || 0)
      const height = Number(entry.row.height || 0)
      const aspect = width > 0 && height > 0 ? width / height : 1
      const portraitBonus = aspect >= 0.7 && aspect <= 1.35 ? 0.08 : 0
      const resolutionBonus = width >= 256 && height >= 256 ? 0.05 : 0

      return {
        id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
        image_url: entry.normalized as string,
        source: 'duckduckgo' as const,
        label: entry.row.title || `Web image ${index + 1}`,
        confidence: Math.min(0.75, 0.5 + portraitBonus + resolutionBonus),
        query,
        source_page_url: entry.row.url || null,
      }
    })
}

/**
 * Register user settings routes
 */
export async function userRoutes(fastify: FastifyInstance) {
  // Apply auth middleware to all routes
  fastify.addHook('preHandler', requireAuth)

  const apiKeyRateLimit = { max: 10, timeWindow: 60_000 }
  const passwordRateLimit = { max: 5, timeWindow: 15 * 60_000 }
  const accountDeletionRateLimit = { max: 5, timeWindow: 15 * 60_000 }
  const dataExportRateLimit = { max: 3, timeWindow: 15 * 60_000 }

  /**
   * GET /api/user/profile
   * Get current user's profile
   */
  fastify.get('/profile', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const supabase = getSupabaseServiceClient()

      const { data, error } = await supabase
        .from('user_profiles')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle()

      if (error) {
        throw new Error(`Failed to get profile: ${error.message}`)
      }

      return reply.send({ data: data ?? defaultUserProfile(user) })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get profile',
      })
    }
  })

  /**
   * PATCH /api/user/profile
   * Update user profile
   */
  fastify.patch('/profile', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const rawBody =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {}

      // Convert empty strings to null for nullable fields
      const sanitizedBody = {
        ...rawBody,
        first_name: rawBody.first_name === '' ? null : rawBody.first_name,
        last_name: rawBody.last_name === '' ? null : rawBody.last_name,
        gender: rawBody.gender === '' ? null : rawBody.gender,
        title_before: rawBody.title_before === '' ? null : rawBody.title_before,
        title_after: rawBody.title_after === '' ? null : rawBody.title_after,
        birthday: rawBody.birthday === '' ? null : rawBody.birthday,
        base_communication_tone:
          rawBody.base_communication_tone === '' ? null : rawBody.base_communication_tone,
        key_achievements: rawBody.key_achievements === '' ? null : rawBody.key_achievements,
        personal_mission_statement:
          rawBody.personal_mission_statement === '' ? null : rawBody.personal_mission_statement,
        public_bio_short: rawBody.public_bio_short === '' ? null : rawBody.public_bio_short,
        public_bio_long: rawBody.public_bio_long === '' ? null : rawBody.public_bio_long,
        personal_website: rawBody.personal_website === '' ? null : rawBody.personal_website,
        linkedin_profile_url:
          rawBody.linkedin_profile_url === '' ? null : rawBody.linkedin_profile_url,
        default_signature_template:
          rawBody.default_signature_template === '' ? null : rawBody.default_signature_template,
        long_term_vision: rawBody.long_term_vision === '' ? null : rawBody.long_term_vision,
        personal_risk_tolerance:
          rawBody.personal_risk_tolerance === '' ? null : rawBody.personal_risk_tolerance,
        global_ai_autonomy_preference:
          rawBody.global_ai_autonomy_preference === ''
            ? null
            : rawBody.global_ai_autonomy_preference,
        display_name: rawBody.display_name === '' ? null : rawBody.display_name,
        avatar_url: rawBody.avatar_url === '' ? null : rawBody.avatar_url,
        bio: rawBody.bio === '' ? null : rawBody.bio,
      }

      const body = updateProfileSchema.parse(sanitizedBody)
      const supabase = getSupabaseServiceClient()
      const previous = await supabase.from('user_profiles').select('*')
        .eq('user_id', user.id).maybeSingle()
      if (previous.error) throw new Error(`Failed to read profile: ${previous.error.message}`)

      // Only supplied fields are writable; canonical identity and home tenant never move.
      const suppliedFields = Object.fromEntries(
        Object.entries(body).filter(([, value]) => value !== undefined)
      )
      const changes = { ...suppliedFields, updated_at: new Date().toISOString() }
      const profileWrite = previous.data
        ? supabase.from('user_profiles').update(changes)
          .eq('id', previous.data.id).eq('user_id', user.id)
        : supabase.from('user_profiles').upsert(
          { ...defaultUserProfile(user), ...changes },
          { onConflict: 'user_id', ignoreDuplicates: true }
        )
      const written = await profileWrite.select().maybeSingle()
      if (written.error) throw new Error(`Failed to update profile: ${written.error.message}`)

      // An identity created concurrently wins; apply this PATCH without replacing its defaults.
      let data = written.data
      if (!data && !previous.data) {
        const retry = await supabase.from('user_profiles').update(changes)
          .eq('user_id', user.id).select().single()
        if (retry.error) throw new Error(`Failed to update profile: ${retry.error.message}`)
        data = retry.data
      }
      if (!data) throw new Error('Canonical user profile is unavailable')

      if (body.timezone !== undefined && previous.data?.timezone !== data.timezone) {
        const memberships = await supabase.from('user_roles').select('tenant_id, role')
          .eq('user_id', user.id)
        if (memberships.error) throw new Error(`Failed to read memberships: ${memberships.error.message}`)
        try {
          for (const membership of memberships.data ?? []) {
            await runWithDatabaseTenantContext({
              tenantId: membership.tenant_id,
              userId: user.id,
              tenantRole: membership.role,
              isPlatformAdmin: false,
            }, () => automationService.recalculateRoutineSchedulesForUser(membership.tenant_id, user.id))
          }
        } catch (scheduleError) {
          fastify.log.error(scheduleError)
          return reply.status(500).send({ error: 'Your profile was saved, but routine schedules could not be refreshed.' })
        }
      }

      return reply.send({ data })
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return reply.status(400).send({
          error: 'Invalid request data',
          details: error.errors,
        })
      }

      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to update profile',
      })
    }
  })

  /**
   * GET /api/user/preferences
   * Get user preferences
   */
  fastify.get('/preferences', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const supabase = getSupabaseServiceClient()

      const { data, error } = await supabase
        .from('user_preferences')
        .select('*')
        .eq('user_id', user.id)
        .maybeSingle()

      if (error) {
        throw new Error(`Failed to get preferences: ${error.message}`)
      }

      const effectivePreferences = normalizeUserPreferencesResponse(
        (data as Record<string, unknown> | null) ?? defaultUserPreferences(user.id)
      )

      const tenantId = request.tenantId || user.tenant_id
      if (tenantId) {
        const tenantDefaultModel = await readWorkspaceDefaultModel(tenantId, user.id)

        if (tenantDefaultModel) {
          return reply.send({
            data: { ...effectivePreferences, default_model: tenantDefaultModel },
          })
        }
      }

      return reply.send({ data: effectivePreferences })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get preferences',
      })
    }
  })

  /**
   * PATCH /api/user/preferences
   * Update user preferences
   */
  fastify.patch('/preferences', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const body = updatePreferencesSchema.parse(request.body)
      const supabase = getSupabaseServiceClient()
      let previousRoutineSettings: string | undefined
      if (body.additional_preferences !== undefined) {
        const previous = await supabase.from('user_preferences').select('additional_preferences')
          .eq('user_id', user.id).maybeSingle()
        if (previous.error) throw new Error('Deine bisherigen Routine-Einstellungen konnten nicht gelesen werden.')
        previousRoutineSettings = routineProfileSettings(previous.data?.additional_preferences)
      }
      const updatePayload: Record<string, unknown> = {
        ...body,
        updated_at: new Date().toISOString(),
      }
      if (body.default_model !== undefined) {
        await requireWorkspaceAiRuntimeManage(request, reply)
        if (reply.sent) return

        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const choiceError = validateApprovedAIRuntimeModelChoices({
          default_model: body.default_model,
        })
        if (choiceError) return sendApprovedModelChoiceError(reply, choiceError)
        const catalogChoiceError = await validateTenantCatalogModelChoices(tenantId, {
          default_model: body.default_model,
        })
        if (catalogChoiceError) return sendApprovedModelChoiceError(reply, catalogChoiceError)

        const normalizedDefaultModel = normalizeAIModelCandidate(body.default_model) || null
        await syncDefaultRuntimeProfileFromSettings({
          tenantId,
          defaultModel: normalizedDefaultModel,
          log: fastify.log,
        })

        delete updatePayload.default_model
      }

      let { data, error } = body.additional_preferences !== undefined ? {
        data: await saveUserWritablePreferences(user.id, {
          ...updatePayload, additional_preferences: body.additional_preferences,
        }, defaultUserPreferences(user.id)),
        error: null,
      } : await supabase
        .from('user_preferences')
        .update(updatePayload)
        .eq('user_id', user.id)
        .select()
        .maybeSingle()

      if (error) {
        throw new Error(`Failed to update preferences: ${error.message}`)
      }

      if (!data && body.additional_preferences === undefined) {
        const insertResult = await supabase
          .from('user_preferences')
          .insert({
            ...defaultUserPreferences(user.id),
            ...updatePayload,
          })
          .select()
          .single()

        if (insertResult.error?.code === '23505') {
          const retryResult = await supabase
            .from('user_preferences')
            .update(updatePayload)
            .eq('user_id', user.id)
            .select()
            .single()
          data = retryResult.data
          error = retryResult.error
        } else {
          data = insertResult.data
          error = insertResult.error
        }
      }

      if (error || !data) {
        throw new Error(`Failed to update preferences: ${error?.message || 'row not returned'}`)
      }
      if (previousRoutineSettings !== undefined && previousRoutineSettings !== routineProfileSettings(data.additional_preferences)) {
        const tenantId = request.tenantId || user.tenant_id
        try {
          if (!tenantId) throw new Error('Kein Arbeitsbereich gewählt.')
          await automationService.recalculateRoutineSchedulesForUser(tenantId, user.id)
        } catch (scheduleError) {
          fastify.log.error(scheduleError)
          return reply.status(500).send({ error: 'Deine Einstellungen wurden gespeichert; die nächsten Routinenläufe konnten noch nicht aktualisiert werden.' })
        }
      }

      const preferences = normalizeUserPreferencesResponse(data as Record<string, unknown>)
      const activeTenantId = request.tenantId || user.tenant_id
      const workspaceDefault = body.default_model !== undefined && activeTenantId
        ? { default_model: await readWorkspaceDefaultModel(activeTenantId, user.id) } : {}
      return reply.send({ data: { ...preferences, ...workspaceDefault } })
    } catch (error: any) {
      if (error.name === 'ZodError') {
        const invalidUiLocale = error.issues?.some(
          (issue: { path?: Array<string | number> }) => issue.path?.[0] === 'ui_locale'
        )
        if (invalidUiLocale) {
          return reply.status(400).send({
            error: {
              code: 'PREFERENCES_INVALID_UI_LOCALE',
              message: 'UI locale must be one of: en, de',
              field: 'ui_locale',
              retryable: false,
            },
          })
        }
        return reply.status(400).send({
          error: 'Invalid request data',
          details: error.errors,
        })
      }

      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to update preferences',
      })
    }
  })

  fastify.get('/ai-runtime', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const tenantId = request.tenantId || user.tenant_id
      if (!tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      let tenantRuntime = await tenantSettingsService.getSetting<Record<string, any>>(
        tenantId,
        'ai_runtime'
      )

      if (!tenantRuntime) {
        const supabase = getSupabaseServiceClient()
        const { data, error } = await supabase
          .from('user_preferences')
          .select('additional_preferences')
          .eq('user_id', user.id)
          .maybeSingle()

        if (error) {
          throw new Error(`Failed to get AI runtime settings: ${error.message}`)
        }

        tenantRuntime =
          data?.additional_preferences &&
          typeof data.additional_preferences === 'object' &&
          data.additional_preferences !== null
            ? ((data.additional_preferences as Record<string, any>).ai_runtime as
                | Record<string, any>
                | undefined) || null
            : null
      }

      const settings = normalizeAiRuntimeSettings(
        tenantRuntime,
        await readWorkspaceDefaultModel(tenantId, user.id)
      )

      let runtimeProfiles: unknown = null
      try {
        const runtimeService = new RuntimeProfileService()
        const profiles = await runtimeService.listProfiles(tenantId)
        const globalDefault = profiles.find(
          (profile) => profile.profile_key === 'default.fast_chat'
        )
        runtimeProfiles = {
          default_fast_chat: globalDefault ? (await runtimeService.enrichObservedProfiles([globalDefault]))[0] : null,
        }
      } catch (profileError) {
        fastify.log.warn({ profileError }, 'Failed to load runtime profile summary')
      }

      const runtimeReadiness = await aiModelRuntimeResolver.getReadiness({
        tenantId,
        userId: user.id,
        runtimeKey: 'canonical_agent.chat',
      })
      const memoryPass = await tenantSettingsService.getSettingRecord<Partial<ChatMemoryPassFlags>>(
        tenantId, CHAT_MEMORY_PASS_SETTING_KEY
      )

      return reply.send({
        data: {
          ...settings,
          runtime_profiles: runtimeProfiles,
          runtime_readiness: runtimeReadiness,
          memory_pass: resolveChatMemoryPassFlags(memoryPass?.value ?? null),
          memory_pass_revision: memoryPass?.revision ?? 0,
        },
      })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get AI runtime settings',
      })
    }
  })

  fastify.patch(
    '/ai-runtime',
    { preHandler: [requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }
        const body = aiRuntimePatchSchema.parse(request.body)
        const { memory_pass: memoryPass, memory_pass_expected_revision: memoryPassRevision,
          chat_model_activation: activationPatch, ...settingsPatch } = body
        if (memoryPass !== undefined || memoryPassRevision !== undefined) {
          if (memoryPass === undefined || memoryPassRevision === undefined || activationPatch !== undefined ||
              Object.values(settingsPatch).some(value => value !== undefined)) {
            return reply.status(400).send({
              error: 'Memory pass flags require their expected revision and a separate settings save',
              code: 'VALIDATION_ERROR',
            })
          }
          try {
            const stored = await tenantSettingsService.upsertSetting({
              tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY, value: memoryPass,
              expectedRevision: memoryPassRevision, actorId: user.id,
              reason: 'chat_memory_pass_update', requestId: request.id,
            })
            return reply.send({ data: {
              memory_pass: resolveChatMemoryPassFlags(stored as Partial<ChatMemoryPassFlags>),
              memory_pass_revision: memoryPassRevision + 1,
            } })
          } catch (error) {
            if (error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION') {
              return reply.status(409).send({
                error: 'Chat memory pass settings changed', code: 'CHAT_MEMORY_PASS_REVISION_CONFLICT',
              })
            }
            throw error
          }
        }
        const choiceError = validateApprovedAIRuntimeModelChoices(settingsPatch)
        if (choiceError) return sendApprovedModelChoiceError(reply, choiceError)
        const catalogChoiceError = await validateTenantCatalogModelChoices(tenantId, settingsPatch)
        if (catalogChoiceError) return sendApprovedModelChoiceError(reply, catalogChoiceError)
        const currentAiRuntime =
          (await tenantSettingsService.getSetting<Record<string, any>>(tenantId, 'ai_runtime')) ||
          {}

        const nextAiRuntime = {
          ...currentAiRuntime,
          ...Object.fromEntries(
            Object.entries(settingsPatch).filter(([, value]) => value !== undefined && value !== '')
          ),
        }

        if (activationPatch) {
          /* "Im Chat anbieten" is a hide switch: everything the keys serve is shown by default, off hides
             one model, on shows it again. Models switched on earlier (`chat_models`) stay valid. */
          const same = (entry: { credential_id: string; native_model: string }) =>
            entry.credential_id === activationPatch.credential_id && entry.native_model === activationPatch.model
          const hiddenWithoutTarget = normalizeHiddenChatModels(currentAiRuntime.chat_models_hidden)
            .filter((entry) => !same(entry))
          nextAiRuntime.chat_models_hidden = activationPatch.enabled
            ? hiddenWithoutTarget
            : [...hiddenWithoutTarget, { credential_id: activationPatch.credential_id, native_model: activationPatch.model }]
          if (!activationPatch.enabled) {
            nextAiRuntime.chat_models = normalizeChatModelActivations(currentAiRuntime.chat_models)
              .filter((entry) => !same(entry))
          }
        }

        // Models are runtime profiles (`/automations`). Copies stored here before 2026-12-29 go.
        delete nextAiRuntime.default_model
        delete nextAiRuntime.auxiliary_model
        delete nextAiRuntime.knowledge_generation_model
        if (body.fallback_model === null) {
          nextAiRuntime.fallback_model = null
        } else if (typeof body.fallback_model === 'string') {
          nextAiRuntime.fallback_model = normalizeAIModelCandidate(body.fallback_model) || null
        }
        if (body.auxiliary_fallback_model === null) {
          nextAiRuntime.auxiliary_fallback_model = null
        } else if (typeof body.auxiliary_fallback_model === 'string') {
          nextAiRuntime.auxiliary_fallback_model =
            normalizeAIModelCandidate(body.auxiliary_fallback_model) || null
        }
        if (body.knowledge_generation_temperature === null) {
          nextAiRuntime.knowledge_generation_temperature = null
        }
        if (body.knowledge_generation_max_tokens === null) {
          nextAiRuntime.knowledge_generation_max_tokens = null
        }
        if (body.knowledge_embedding_provider_name === null) {
          nextAiRuntime.knowledge_embedding_provider_name = null
        }
        if (body.knowledge_embedding_model === null) {
          nextAiRuntime.knowledge_embedding_model = null
        }

        const stored = await tenantSettingsService.upsertSetting({
          tenantId,
          key: 'ai_runtime',
          value: nextAiRuntime,
          actorId: user.id,
          reason: 'tenant_ai_runtime_update',
          requestId: request.id,
        })

        const runtimeProfileWarnings = await syncDefaultRuntimeProfileFromSettings({
          tenantId,
          defaultModel: normalizeAIModelCandidate(settingsPatch.default_model),
          log: fastify.log,
        })
        const settings = normalizeAiRuntimeSettings(
          stored,
          await readWorkspaceDefaultModel(tenantId, user.id)
        )

        return reply.send({
          data: settings,
          runtime_profile_warnings: runtimeProfileWarnings,
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }
        if (error instanceof AIBudgetExceededError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        if (error instanceof ProviderDiscoveryBusyError) {
          return reply.status(429).send({ error: error.message, code: error.code })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to update AI runtime settings',
        })
      }
    }
  )

  fastify.get('/avatar-candidates', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const query = z.object({ q: z.string().max(200).optional() }).parse(request.query || {})
      const supabase = getSupabaseServiceClient()

      const { data: profile } = await supabase
        .from('user_profiles')
        .select('display_name, first_name, last_name')
        .eq('user_id', user.id)
        .single()

      const resolvedName =
        (typeof query.q === 'string' && query.q.trim()) ||
        (typeof profile?.display_name === 'string' && profile.display_name.trim()) ||
        [profile?.first_name, profile?.last_name]
          .filter((value) => typeof value === 'string' && value.trim().length > 0)
          .join(' ')
          .trim() ||
        (typeof user.email === 'string' ? user.email.split('@')[0] : '') ||
        'profile avatar'

      const queries = Array.from(
        new Set(
          [
            resolvedName,
            user.email ? `${resolvedName} ${user.email.split('@')[1] || ''}`.trim() : '',
            `${resolvedName} portrait`.trim(),
          ].filter((value) => value.length > 0)
        )
      )

      let candidates: UserAvatarCandidate[] = []
      for (const searchQuery of queries) {
        const found = await searchDuckDuckGoImages(searchQuery, 6)
        candidates = [...candidates, ...found]
        if (candidates.length >= 10) break
      }

      if (user.email) {
        const emailHash = createHash('md5').update(user.email.trim().toLowerCase()).digest('hex')
        candidates.unshift({
          id: `gravatar-${emailHash}`,
          image_url: `https://www.gravatar.com/avatar/${emailHash}?s=512&d=404`,
          source: 'gravatar',
          label: 'Gravatar',
          confidence: 0.5,
          source_page_url: null,
        })
      }

      const deduped = Array.from(
        candidates.reduce<Map<string, UserAvatarCandidate>>((map, candidate) => {
          const key = candidate.image_url.trim().toLowerCase()
          if (!map.has(key)) map.set(key, candidate)
          return map
        }, new Map())
      )
        .map(([, candidate]) => candidate)
        .slice(0, 6)

      return reply.send({
        candidates: deduped,
        query: resolvedName,
      })
    } catch (error: any) {
      if (error?.name === 'ZodError') {
        return reply.status(400).send({
          error: 'Invalid request data',
          details: error.errors,
        })
      }
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to fetch avatar candidates',
      })
    }
  })

  /**
   * POST /api/user/avatar
   * Upload avatar image
   */
  fastify.post('/avatar', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!

      const contentType = request.headers['content-type']
      let fileBuffer: Buffer
      let uploadMime = 'image/webp'

      if (contentType?.startsWith('multipart/form-data')) {
        const data = await request.file()
        if (!data) {
          return reply.status(400).send({
            error: 'No file uploaded',
          })
        }

        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp']
        if (!data.mimetype || !allowedTypes.includes(data.mimetype)) {
          return reply.status(400).send({
            error: 'Invalid file type. Only JPG, PNG, and WebP are allowed',
          })
        }

        const maxSize = 5 * 1024 * 1024
        const rawBuffer = await data.toBuffer()
        if (rawBuffer.length > maxSize) {
          return reply.status(400).send({
            error: 'File too large. Maximum size is 5MB',
          })
        }

        fileBuffer = rawBuffer
        uploadMime = data.mimetype
      } else {
        const body = z
          .object({
            image_url: z.string().url(),
            source: z.string().max(100).optional(),
            crop: z
              .object({
                zoom: z.number().min(1).max(2.5).optional(),
                offset_x: z.number().min(-100).max(100).optional(),
                offset_y: z.number().min(-100).max(100).optional(),
              })
              .optional(),
          })
          .parse(request.body ?? {})

        const normalizedUrl = normalizeHttpsImageUrl(body.image_url)
        if (!normalizedUrl) {
          return reply.status(400).send({
            error: 'Invalid image_url',
          })
        }

        const rawBuffer = await fetchImageBufferFromUrl(normalizedUrl)
        fileBuffer = await processAvatarTo256Webp(rawBuffer, body.crop)
        uploadMime = 'image/webp'
      }

      const tenantId = request.tenantId || user.tenant_id
      if (!tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      const avatar = await storeCanonicalUserAvatar(user, tenantId, fileBuffer, uploadMime)

      return reply.send({
        data: {
          avatar_url: avatar.url,
          path: avatar.path,
        },
      })
    } catch (error: any) {
      if (error instanceof UserAvatarProfileError) {
        return reply.status(error.statusCode).send({
          error: error.message,
          code: error.code,
          retryable: error.retryable,
        })
      }
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to upload avatar',
      })
    }
  })

  /**
   * DELETE /api/user/avatar
   * Remove current user's avatar reference
   */
  fastify.delete('/avatar', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const tenantId = request.tenantId || user.tenant_id
      if (!tenantId) {
        return reply.status(400).send({ error: 'Active tenant is required' })
      }

      await avatarStorageService.clearUserAvatarReference(tenantId, user.id)
      return reply.status(204).send()
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to remove avatar',
      })
    }
  })

  /**
   * GET /api/user/sessions
   * The sign-ins of the person who asks, from the auth server's own list
   */
  fastify.get('/sessions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return reply.send({ data: await listOwnSignIns(request.user!) })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({ error: 'Failed to get sessions' })
    }
  })

  /**
   * DELETE /api/user/sessions?which=other_devices|automatic
   * Sign out all other devices, or end all automatic accesses. This sign-in always stays.
   */
  fastify.delete('/sessions', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({ which: z.enum(['other_devices', 'automatic']) }).safeParse(request.query)
    if (!query.success) return reply.status(400).send({ error: 'Invalid choice of sessions' })
    return endSignIns(request, reply, query.data.which)
  })

  /**
   * DELETE /api/user/sessions/:id
   * Sign out one device
   */
  fastify.delete('/sessions/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid session ID' })
    return endSignIns(request, reply, 'one', params.data.id)
  })

  async function endSignIns(request: FastifyRequest, reply: FastifyReply, which: SignInChoice, sessionId?: string) {
    try {
      const ended = await endOwnSignIns(request.user!, which, sessionId)
      if (ended === null) return reply.status(503).send({ error: 'Signing out devices is not available yet' })
      return reply.send({ data: { ended } })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({ error: 'Failed to end sessions' })
    }
  }

  /**
   * GET /api/user/api-keys
   * Get all API keys for the current user
   */
  fastify.get(
    '/api-keys',
    { preHandler: [requireWorkspaceIntegrationCredentials] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const apiKeys = await tenantApiKeyService.listTenantApiKeys(tenantId)
        const stored = new Map<string, Awaited<ReturnType<typeof listModelCapabilities>>>()
        const data = []
        for (const key of apiKeys) {
          const provider = modelCapabilityProviderForKey(key)
          if (!stored.has(provider)) stored.set(provider, await listModelCapabilities({ tenantId, provider }))
          data.push({ ...key, model_capabilities: { state: 'stored_observations' as const, models: stored.get(provider) } })
        }
        reply.header('Cache-Control', 'no-store')
        return reply.send({ data })
      } catch (error: any) {
        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to get API keys',
        })
      }
    }
  )

  /**
   * POST /api/user/api-keys
   * Add a new API key
   */
  fastify.post(
    '/api-keys',
    {
      preHandler: [requireWorkspaceIntegrationCredentials],
      config: { rateLimit: apiKeyRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const body = z
          .object({
            provider: aiProviderSchema,
            api_key: z.string().min(10),
            base_url: z.string().url().optional(),
            // Name of the key. Auto-suggested from the base URL when omitted,
            // but it is the credential's identity, so the caller owns it.
            provider_name: z.string().trim().min(1).max(64).optional(),
            // Explicit intent to overwrite an existing key of the same name.
            // Without it a name collision is an error, never a silent replace.
            replace_existing: z.boolean().optional(),
          })
          .parse(request.body)

        // Ensure tenant_id exists
        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({
            error: 'User tenant not found. Please contact support.',
          })
        }

        const detectedProviderName =
          body.provider_name || detectProviderName(body.base_url, body.provider as AIProvider)

        // Guarded here rather than in the service: the platform's own flows
        // (search settings, the universal connector) legitimately write these
        // names through the same service and must stay able to.
        if (isReservedProviderName(detectedProviderName)) {
          const reserved = new ReservedProviderNameError(detectedProviderName)
          return reply.status(409).send({ error: reserved.message, code: reserved.code })
        }

        const apiKey = body.replace_existing
          ? await tenantApiKeyService.createOrReplaceTenantApiKey({
              tenantId,
              actorId: user.id,
              providerType: body.provider as AIProvider,
              providerName: detectedProviderName,
              apiKey: body.api_key,
              baseUrl: body.base_url || null,
            })
          : await tenantApiKeyService.createTenantApiKey({
              tenantId,
              actorId: user.id,
              providerType: body.provider as AIProvider,
              providerName: detectedProviderName,
              apiKey: body.api_key,
              baseUrl: body.base_url || null,
            })

        // The credential is already committed. Discovery failure remains visible and does
        // not pretend the provider has no models or undo the user's saved connection.
        let modelDiscovery: { models: Awaited<ReturnType<typeof discoverTenantKeyModels>> | null; error: { code: string } | null }
        try {
          const models = await withProviderDiscoverySlot(tenantId, () => discoverTenantKeyModels({
            tenantId, credentialId: apiKey.id, actorUserId: user.id, refreshProbes: true,
          }))
          modelDiscovery = { models, error: null }
        } catch {
          modelDiscovery = { models: null, error: { code: 'MODEL_DISCOVERY_UNAVAILABLE' } }
        }
        reply.header('Cache-Control', 'no-store')
        return reply.send({ data: apiKey, model_discovery: modelDiscovery })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        if (error instanceof TenantApiKeyNameConflictError) {
          return reply.status(409).send({
            error: error.message,
            code: error.code,
            existing: error.existing,
          })
        }

        if (error instanceof InvalidProviderNameError) {
          return reply.status(400).send({ error: error.message, code: error.code })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to create API key',
        })
      }
    }
  )

  /**
   * DELETE /api/user/api-keys/:id
   * Delete an API key
   */
  fastify.delete(
    '/api-keys/:id',
    {
      preHandler: [requireWorkspaceIntegrationCredentials],
      config: { rateLimit: apiKeyRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const { id } = z
          .object({
            id: z.string().uuid(),
          })
          .parse(request.params)

        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        await tenantApiKeyService.deleteTenantApiKey(tenantId, id)

        return reply.status(204).send()
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid API key ID',
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to delete API key',
        })
      }
    }
  )

  /**
   * POST /api/user/api-keys/test
   * Test an unsaved API key
   */
  fastify.post(
    '/api-keys/test',
    {
      preHandler: [requireWorkspaceIntegrationCredentials],
      config: { rateLimit: apiKeyRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }
        const body = z
          .object({
            provider: aiProviderSchema,
            api_key: z.string().min(10),
            base_url: z.string().url().optional(),
          })
          .parse(request.body)

        const result = await withProviderDiscoverySlot(tenantId, () =>
          testApiKey(body.provider as AIProvider, body.api_key, body.base_url, {
            tenantId,
            actorUserId: request.user?.id,
          })
        )

        return reply.send({ data: result })
      } catch (error: any) {
        if (error instanceof AIBudgetExceededError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        if (error instanceof ProviderDiscoveryBusyError) {
          return reply.status(429).send({ error: error.message, code: error.code })
        }
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to test API key',
        })
      }
    }
  )

  /**
   * POST /api/user/api-keys/:id/test
   * Test a saved API key owned by the authenticated user.
   */
  fastify.post(
    '/api-keys/:id/test',
    {
      preHandler: [requireWorkspaceIntegrationCredentials],
      config: { rateLimit: apiKeyRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const { id } = z
          .object({
            id: z.string().uuid(),
          })
          .parse(request.params)

        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        let tenantKey: Awaited<ReturnType<typeof tenantApiKeyService.getTenantApiKey>>
        try {
          tenantKey = await tenantApiKeyService.getTenantApiKey(tenantId, id)
        } catch {
          return reply.status(404).send({ error: 'API key not found' })
        }

        const provider = tenantKey.row.provider_type as AIProvider
        if (!supportedAiProviderTypes.includes(provider)) {
          return reply.status(400).send({ error: `Unsupported provider: ${provider}` })
        }

        const result = await withProviderDiscoverySlot(tenantId, () =>
          testApiKey(provider, tenantKey.apiKey, tenantKey.baseUrl, {
            tenantId,
            actorUserId: user.id,
            credentialId: id,
          })
        )

        if (result.valid) {
          await tenantApiKeyService.updateLastUsed(tenantId, id)
        }

        return reply.send({ data: result })
      } catch (error: any) {
        if (error instanceof AIBudgetExceededError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        if (error instanceof ProviderDiscoveryBusyError) {
          return reply.status(429).send({ error: error.message, code: error.code })
        }
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid API key ID',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to test API key',
        })
      }
    }
  )

  /**
   * GET /api/user/supported-providers
   * Get list of supported AI providers
   */
  fastify.get('/supported-providers', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const providers = getSupportedProviders()

      return reply.send({
        data: providers.map((provider) => ({
          ...provider,
          capability_group: getProviderGroup(provider.value),
        })),
        capability_registry: listProviderCapabilityGroups(),
      })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get supported providers',
      })
    }
  })

  /**
   * GET /api/user/available-models
   * Get available models from user's connected API keys
   */
  fastify.get(
    '/available-models',
    {
      preHandler: [requireWorkspaceAiRuntimeRead],
      config: { rateLimit: apiKeyRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const tenantId = request.tenantId || user.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const query = z.object({ refresh: z.enum(['true', 'false']).optional(), credential_id: z.string().uuid().optional() }).strict().parse(request.query ?? {})
        const apiKeys = (await tenantApiKeyService.listTenantApiKeys(tenantId)).filter(
          (key) =>
            key.is_active && (supportedAiProviderTypes.includes(key.provider_type as AIProvider) ||
              (process.env.SARA_DEPLOYMENT_MODE === 'foss' && key.provider_type === FOSS_CUSTOM_PROVIDER_TYPE)) &&
            (!query.credential_id || key.id === query.credential_id)
        )

        if (query.credential_id && apiKeys.length === 0) return reply.status(404).send({ error: 'API key not found' })

        fastify.log.info({ tenantId, keyCount: apiKeys.length }, 'Provider model discovery started')

        if (!apiKeys || apiKeys.length === 0) {
          return reply.send({ data: [] })
        }

        // Fetch models from each provider under a tenant-scoped concurrency cap.
        const allModels = await withProviderDiscoverySlot(tenantId, async () => {
          const discovered: Array<Awaited<ReturnType<typeof discoverTenantKeyModels>>[number] & {
            provider: string; capability: unknown; registry_known: boolean;
            deprecated: boolean; deprecatedReason?: string; selection_available: boolean;
          }> = []

          for (const keyRecord of apiKeys) {
            const models = await discoverTenantKeyModels({ tenantId, credentialId: keyRecord.id,
              actorUserId: user.id, refreshProbes: query.refresh === 'true' })

            fastify.log.info(
              { tenantId, provider: keyRecord.provider_name, modelCount: models.length },
              'Provider model discovery completed'
            )

            for (const model of models) {
              const providerKey = model.chat_provider ??
                normalizeProviderKey(modelCapabilityProviderForKey(keyRecord))
              const capability =
                providerKey &&
                getProviderModelCapability({ provider: providerKey, model: model.id })
              discovered.push({
                ...model,
                capability,
                selection_available: Boolean(model.selection_model),
                registry_known: Boolean(capability),
                deprecated: capability?.deprecated ?? false,
                deprecatedReason: capability?.deprecatedReason,
              })
            }
          }
          return discovered
        })

        reply.header('Cache-Control', 'no-store')
        return reply.send({ data: allModels })
      } catch (error: any) {
        if (error instanceof z.ZodError) return reply.status(400).send({ error: 'Invalid model discovery request.' })
        if (error instanceof AIBudgetExceededError) {
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        }
        if (error instanceof ProviderDiscoveryBusyError) {
          return reply.status(429).send({ error: error.message, code: error.code })
        }
        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Provider model discovery is unavailable; stored observations remain available.',
          code: 'MODEL_DISCOVERY_UNAVAILABLE',
          reason: modelDiscoveryFailure(error),
        })
      }
    }
  )

  /**
   * POST /api/user/data-export
   * Request a data export
   */
  fastify.post(
    '/data-export',
    { config: { rateLimit: dataExportRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const supabase = getSupabaseServiceClient()

        const exportRequest = await createExportRequest(user.id, supabase)

        return reply.send({ data: exportRequest })
      } catch (error: any) {
        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to create export request',
        })
      }
    }
  )

  /**
   * GET /api/user/data-export
   * Get all export requests for the current user
   */
  fastify.get('/data-export', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const supabase = getSupabaseServiceClient()

      const exports = await getExportRequests(user.id, supabase)

      return reply.send({ data: exports })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get export requests',
      })
    }
  })

  /**
   * GET /api/user/data-export/:id
   * Get a specific export request
   */
  fastify.get<{ Params: { id: string } }>('/data-export/:id', async (request, reply) => {
    try {
      const user = request.user!
      const { id } = z
        .object({
          id: z.string().uuid(),
        })
        .parse(request.params)
      const supabase = getSupabaseServiceClient()

      const exportRequest = await getExportRequest(id, user.id, supabase)

      return reply.send({ data: exportRequest })
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return reply.status(400).send({
          error: 'Invalid export request ID',
        })
      }

      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get export request',
      })
    }
  })

  /**
   * POST /api/user/account-deletion
   * Request account deletion
   */
  fastify.post(
    '/account-deletion',
    { config: { rateLimit: accountDeletionRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const body = z
          .object({
            reason: z.string().optional(),
          })
          .parse(request.body)
        const supabase = getSupabaseServiceClient()

        const deletionRequest = await createDeletionRequest(user.id, body.reason || null, supabase)

        return reply.send({ data: deletionRequest })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to create deletion request',
        })
      }
    }
  )

  /**
   * GET /api/user/account-deletion
   * Get account deletion request status
   */
  fastify.get('/account-deletion', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = request.user!
      const supabase = getSupabaseServiceClient()

      const deletionRequest = await getDeletionRequest(user.id, supabase)

      return reply.send({ data: deletionRequest })
    } catch (error: any) {
      fastify.log.error(error)
      return reply.status(500).send({
        error: error.message || 'Failed to get deletion request',
      })
    }
  })

  /**
   * DELETE /api/user/account-deletion
   * Cancel account deletion request
   */
  fastify.delete(
    '/account-deletion',
    { config: { rateLimit: accountDeletionRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const supabase = getSupabaseServiceClient()

        await cancelDeletionRequest(user.id, supabase)

        return reply.status(204).send()
      } catch (error: any) {
        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to cancel deletion request',
        })
      }
    }
  )

  /**
   * POST /api/user/password
   * Change user password
   */
  fastify.post(
    '/password',
    { config: { rateLimit: passwordRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = request.user!
        const body = z
          .object({
            current_password: z.string().min(8).optional(),
            new_password: z.string().min(8).optional(),
            currentPassword: z.string().min(8).optional(),
            newPassword: z.string().min(8).optional(),
          })
          .transform((value, ctx) => {
            const currentPassword = value.current_password ?? value.currentPassword
            const newPassword = value.new_password ?? value.newPassword

            if (!currentPassword) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['current_password'],
                message: 'Current password is required',
              })
            }

            if (!newPassword) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['new_password'],
                message: 'New password is required',
              })
            }

            return { currentPassword, newPassword }
          })
          .parse(request.body)

        // Verify current password by attempting to sign in
        const probe = getSupabaseServiceClient()
        const { error: signInError } = await probe.auth.signInWithPassword({
          email: user.email!,
          password: body.currentPassword!,
        })

        if (signInError) {
          return reply.status(400).send({
            error: 'Current password is incorrect',
          })
        }

        // As the person and not as administrator: Auth then keeps this sign-in and ends all others.
        const updateError = await changeOwnPassword(request.headers.authorization!.substring(7), body.newPassword!)
        if (updateError) {
          await probe.auth.signOut({ scope: 'local' })
          if (updateError === 'same_password') {
            return reply.status(422).send({ error: 'The new password is the current one' })
          }
          throw new Error(`Failed to update password: ${updateError}`)
        }
        signInSessions.forget()

        return reply.send({
          data: {
            message: 'Password updated successfully',
          },
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: error.message || 'Failed to update password',
        })
      }
    }
  )
}
