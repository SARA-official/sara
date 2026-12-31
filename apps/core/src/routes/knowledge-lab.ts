import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { writePreferenceSibling } from '../onboarding/onboardingPreferenceBoundary'
import { getSupabaseServiceClient } from '../lib/auth'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceLabsAccess } from '../middleware/settingsCapabilities'
import { resolveLabsTenantId } from './labs-tenant-context'
import {
  CONTACT_GENERAL_PROMPT_VERSION,
  CONTACT_GENERAL_SYSTEM_PROMPT,
  CONTACT_LATEST_STATUS_PROMPT_VERSION,
  CONTACT_LATEST_STATUS_SYSTEM_PROMPT,
  type ContactKnowledgeVariant,
  type ContactSourceConfig,
  type ContactSourceGroupKey,
  type ContactSourceGroupTier,
  getKnowledgeGenerationService,
} from '../services/KnowledgeGenerationService'
import { getKnowledgeLabService } from '../services/KnowledgeLabService'

const searchQuerySchema = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

const inventoryParamsSchema = z.object({
  id: z.string().uuid(),
})

const inventoryQuerySchema = z.object({
  recipe_type: z.enum(['general', 'latest_status']).optional().default('general'),
})

const sourceRulesSchema = z.object({
  recencyDays: z.number().int().min(1).max(3650).nullable().optional(),
  minSignalStrength: z.number().min(0).max(100).nullable().optional(),
  includeIndirect: z.boolean().optional(),
  includeLowSignalOneOffEmails: z.boolean().optional(),
  minConversationMessages: z.number().int().min(1).max(50).nullable().optional(),
  oneOffHighSignalThreshold: z.number().min(0).max(100).nullable().optional(),
  workstreamMergeStrictness: z.enum(['strict', 'balanced', 'aggressive']).optional(),
  cohortMinSharedThreads: z.number().int().min(1).max(50).nullable().optional(),
  graphMinStrength: z.number().min(0).max(100).nullable().optional(),
})

const sourceGroupsSchema = z.record(
  z.enum([
    'direct_contact_identity',
    'confirmed_company_links',
    'inferred_affiliation_hints',
    'direct_multi_message_threads',
    'one_off_emails',
    'direct_workstreams',
    'direct_recent_interactions',
    'cohorts',
    'graph_edges',
    'linked_tasks',
    'linked_notes',
    'linked_calendar_events',
  ] as [ContactSourceGroupKey, ...ContactSourceGroupKey[]]),
  z.enum(['primary', 'supporting', 'weak', 'off'] as [
    ContactSourceGroupTier,
    ...ContactSourceGroupTier[],
  ])
)

const contextCapsSchema = z.record(z.string(), z.number().int().min(0).max(50))
const itemOverrideSchema = z.object({
  include: z.boolean().optional(),
  tier: z
    .enum(['primary', 'supporting', 'weak', 'off'] as [
      ContactSourceGroupTier,
      ...ContactSourceGroupTier[],
    ])
    .optional(),
})
const itemOverridesSchema = z.record(z.string(), itemOverrideSchema)

const sourceConfigSchema = z.object({
  source_groups: sourceGroupsSchema.optional(),
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  rules: sourceRulesSchema.optional(),
})

const previewBodySchema = z.object({
  recipe_type: z.enum(['general', 'latest_status']),
  source_mode: z.enum(['live', 'simulated']).optional().default('live'),
  selected_model: z.string().max(200).nullable().optional(),
  base_prompt_version: z.string().max(100).optional(),
  custom_prompt: z.string().max(50000).nullable().optional(),
  source_groups: sourceGroupsSchema.optional(),
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  source_config: sourceConfigSchema.optional(),
})

const sourceRecipeCreateSchema = z.object({
  entity_type: z.literal('contact'),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  is_personal: z.boolean().optional(),
  source_groups: sourceGroupsSchema.optional(),
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  rules: sourceRulesSchema.optional(),
  notes: z.string().max(4000).nullable().optional(),
})

const sourceRecipePatchSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  source_groups: sourceGroupsSchema.optional(),
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  rules: sourceRulesSchema.optional(),
  notes: z.string().max(4000).nullable().optional(),
})

const recipeCreateSchema = z.object({
  entity_type: z.literal('contact'),
  recipe_type: z.enum(['general', 'latest_status']),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  is_personal: z.boolean().optional(),
  base_prompt_version: z.string().min(1).max(100),
  custom_prompt: z.string().max(50000).nullable().optional(),
  selected_model: z.string().max(200).nullable().optional(),
  source_groups: sourceGroupsSchema,
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  notes: z.string().max(4000).nullable().optional(),
})

const recipePatchSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  base_prompt_version: z.string().min(1).max(100).optional(),
  custom_prompt: z.string().max(50000).nullable().optional(),
  selected_model: z.string().max(200).nullable().optional(),
  source_groups: sourceGroupsSchema.optional(),
  context_caps: contextCapsSchema.optional(),
  item_overrides: itemOverridesSchema.optional(),
  notes: z.string().max(4000).nullable().optional(),
})

const legacySessionStateSchema = z.object({
  selected_contact_id: z.string().uuid().nullable().optional(),
  active_mode: z.enum(['sources', 'rollups']).optional(),
  recipe_type: z.enum(['general', 'latest_status']).optional(),
  loaded_recipe_ids: z
    .record(z.enum(['general', 'latest_status']), z.string().uuid().nullable())
    .optional(),
  recipe_state: z
    .record(
      z.enum(['general', 'latest_status']),
      z.object({
        selectedModel: z.string().optional(),
        basePromptVersion: z.string().optional(),
        customPromptEnabled: z.boolean().optional(),
        customPrompt: z.string().optional(),
        sourceGroups: z
          .record(z.string(), z.enum(['primary', 'supporting', 'weak', 'off']))
          .optional(),
        contextCaps: z.record(z.string(), z.number().int().min(0).max(50)).optional(),
        itemOverrides: itemOverridesSchema.optional(),
      })
    )
    .optional(),
})

const sourceLabSessionStateSchema = z.object({
  loaded_source_recipe_id: z.string().uuid().nullable().optional(),
  source_state: sourceConfigSchema.nullable().optional(),
})

const rollupRecipeSessionStateSchema = z.object({
  selectedModel: z.string().optional(),
  basePromptVersion: z.string().optional(),
  customPromptEnabled: z.boolean().optional(),
  customPrompt: z.string().optional(),
  sourceGroups: z.record(z.string(), z.enum(['primary', 'supporting', 'weak', 'off'])).optional(),
  contextCaps: z.record(z.string(), z.number().int().min(0).max(50)).optional(),
  itemOverrides: itemOverridesSchema.optional(),
})

const currentSessionStateSchema = z.object({
  selected_contact_id: z.string().uuid().nullable().optional(),
  active_mode: z.enum(['sources', 'rollups']).optional(),
  source_lab: sourceLabSessionStateSchema.optional(),
  rollup_lab: z
    .object({
      recipe_type: z.enum(['general', 'latest_status']).optional(),
      source_mode: z.enum(['live', 'simulated']).optional(),
      loaded_recipe_ids: z
        .record(z.enum(['general', 'latest_status']), z.string().uuid().nullable())
        .optional(),
      recipe_state: z
        .record(z.enum(['general', 'latest_status']), rollupRecipeSessionStateSchema)
        .optional(),
    })
    .optional(),
})

const sessionStateSchema = currentSessionStateSchema.or(legacySessionStateSchema)

async function getOrCreateUserPreferences(userId: string) {
  const supabase = getSupabaseServiceClient()
  const { data, error } = await supabase
    .from('user_preferences')
    .select('*')
    .eq('user_id', userId)
    .single()

  if (!error && data) return data
  if (error && error.code !== 'PGRST116') {
    throw new Error(`Failed to load user preferences: ${error.message}`)
  }

  const { data: created, error: createError } = await supabase
    .from('user_preferences')
    .insert({
      user_id: userId,
      theme: 'system',
      density: 'comfortable',
      email_notifications_enabled: true,
      push_notifications_enabled: false,
      notification_frequency: 'immediate',
      auto_archive_completed_tasks: true,
      task_reminder_hours: 24,
      week_start_day: 'monday',
      show_weekends: true,
      additional_preferences: {},
    })
    .select('*')
    .single()

  if (createError) {
    throw new Error(`Failed to create user preferences: ${createError.message}`)
  }
  return created
}

const recipeListQuerySchema = z.object({
  entity_type: z.literal('contact').optional().default('contact'),
  recipe_type: z.enum(['general', 'latest_status']),
})

const sourceRecipeListQuerySchema = z.object({
  entity_type: z.literal('contact').optional().default('contact'),
})

const recipeIdParamsSchema = z.object({ id: z.string().uuid() })

function promptTextFor(version: string, recipeType: ContactKnowledgeVariant): string {
  if (version === CONTACT_GENERAL_PROMPT_VERSION) return CONTACT_GENERAL_SYSTEM_PROMPT
  if (version === CONTACT_LATEST_STATUS_PROMPT_VERSION) return CONTACT_LATEST_STATUS_SYSTEM_PROMPT
  return recipeType === 'latest_status'
    ? CONTACT_LATEST_STATUS_SYSTEM_PROMPT
    : CONTACT_GENERAL_SYSTEM_PROMPT
}

function toSourceConfig(
  input?: z.infer<typeof sourceConfigSchema>
): ContactSourceConfig | undefined {
  if (!input) return undefined
  return {
    sourceGroups: (input.source_groups || {}) as ContactSourceConfig['sourceGroups'],
    contextCaps: input.context_caps || {},
    itemOverrides: input.item_overrides || {},
    rules: input.rules || {},
  }
}

function normalizeSessionState(session: Record<string, unknown> | null | undefined) {
  if (!session) return null
  if ('source_lab' in session || 'rollup_lab' in session) {
    const current = currentSessionStateSchema.safeParse(session)
    return current.success ? current.data : null
  }
  const legacy = legacySessionStateSchema.safeParse(session)
  if (!legacy.success) return null
  return {
    selected_contact_id: legacy.data.selected_contact_id || null,
    active_mode: legacy.data.active_mode || 'sources',
    source_lab: {
      loaded_source_recipe_id: null,
      source_state: null,
    },
    rollup_lab: {
      recipe_type: legacy.data.recipe_type || 'general',
      source_mode: 'live',
      loaded_recipe_ids: legacy.data.loaded_recipe_ids || {
        general: null,
        latest_status: null,
      },
      recipe_state: legacy.data.recipe_state || {},
    },
  }
}

function scrubKnowledgeLabSession(raw: unknown) {
  if (raw === undefined) {
    return { session: null, changed: false }
  }
  const session = normalizeSessionState(
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  )
  return {
    session,
    changed: JSON.stringify(raw) !== JSON.stringify(session),
  }
}

export async function knowledgeLabRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', requireWorkspaceLabsAccess)

  fastify.get(
    '/api/knowledge-lab/contacts/search',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const query = searchQuerySchema.parse(request.query)
        const results = await getKnowledgeLabService().searchContacts(
          tenantId,
          query.q,
          query.limit
        )
        return reply.status(200).send({ results })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to search lab contacts')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to search contacts' })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/contact/:id/inventory',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const query = inventoryQuerySchema.parse(request.query)
        const generation = getKnowledgeGenerationService()
        const existingRecipes = await getKnowledgeLabService().listRecipes(
          tenantId,
          'contact',
          query.recipe_type,
          request.user?.id || null
        )
        const activeRecipe = existingRecipes.find(
          (recipe) => recipe.is_active_default && !recipe.archived_at
        )
        const inventory = await getKnowledgeLabService().getContactInventory(
          tenantId,
          params.id,
          query.recipe_type
        )
        if (!inventory) return reply.status(404).send({ error: 'Contact not found' })
        return reply.status(200).send({
          inventory,
          default_recipe: activeRecipe
            ? {
                recipeType: query.recipe_type,
                sourceGroups:
                  activeRecipe.source_groups_json &&
                  typeof activeRecipe.source_groups_json === 'object'
                    ? (activeRecipe.source_groups_json as Record<string, string>)
                    : undefined,
                contextCaps:
                  activeRecipe.context_caps_json &&
                  typeof activeRecipe.context_caps_json === 'object'
                    ? (activeRecipe.context_caps_json as Record<string, number>)
                    : undefined,
                itemOverrides:
                  activeRecipe.item_overrides_json &&
                  typeof activeRecipe.item_overrides_json === 'object'
                    ? (activeRecipe.item_overrides_json as Record<
                        string,
                        { include?: boolean; tier?: string }
                      >)
                    : undefined,
                selectedModel: activeRecipe.selected_model || null,
                promptOverride: activeRecipe.custom_prompt
                  ? {
                      version: activeRecipe.base_prompt_version,
                      systemPrompt: activeRecipe.custom_prompt,
                    }
                  : generation.getDefaultContactRecipeConfig(query.recipe_type).promptOverride,
              }
            : generation.getDefaultContactRecipeConfig(query.recipe_type),
          prompt_catalog: [
            {
              recipe_type: 'general',
              version: CONTACT_GENERAL_PROMPT_VERSION,
              text: CONTACT_GENERAL_SYSTEM_PROMPT,
            },
            {
              recipe_type: 'latest_status',
              version: CONTACT_LATEST_STATUS_PROMPT_VERSION,
              text: CONTACT_LATEST_STATUS_SYSTEM_PROMPT,
            },
          ],
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load contact inventory')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load inventory' })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/contact/:id/source-inventory',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const inventory = await getKnowledgeLabService().getContactSourceInventory(
          tenantId,
          params.id
        )
        if (!inventory) return reply.status(404).send({ error: 'Contact not found' })
        const activeRecipe = (
          await getKnowledgeLabService().listSourceRecipes(
            tenantId,
            'contact',
            request.user?.id || null
          )
        ).find((recipe) => recipe.is_active_default && !recipe.archived_at)
        return reply.status(200).send({
          inventory,
          default_source_recipe: activeRecipe || null,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load contact source inventory')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load source inventory',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/contact/:id/graph',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const query = inventoryQuerySchema.parse(request.query)
        const graph = await getKnowledgeLabService().getContactGraph(
          tenantId,
          params.id,
          query.recipe_type
        )
        if (!graph) return reply.status(404).send({ error: 'Contact not found' })
        return reply.status(200).send({ graph })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load contact graph')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load graph' })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/contact/:id/source-graph',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const graph = await getKnowledgeLabService().getContactSourceGraph(tenantId, params.id)
        if (!graph) return reply.status(404).send({ error: 'Contact not found' })
        return reply.status(200).send({ graph })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load contact source graph')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load source graph' })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/contact/:id/source-preview',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const body = sourceConfigSchema.parse(request.body)
        const preview = await getKnowledgeLabService().previewContactSources(
          tenantId,
          params.id,
          toSourceConfig(body)
        )
        if (!preview) return reply.status(404).send({ error: 'Contact not found' })
        return reply.status(200).send(preview)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to preview contact sources')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to preview contact sources',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/contact/:id/preview',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = inventoryParamsSchema.parse(request.params)
        const body = previewBodySchema.parse(request.body)
        const recipeType = body.recipe_type as ContactKnowledgeVariant
        const preview = await getKnowledgeLabService().previewContact(
          tenantId,
          params.id,
          userId,
          {
            recipeType,
            selectedModel: body.selected_model || null,
            sourceGroups: body.source_groups,
            contextCaps: body.context_caps,
            itemOverrides: body.item_overrides,
            promptOverride: {
              version:
                body.base_prompt_version ||
                (recipeType === 'latest_status'
                  ? CONTACT_LATEST_STATUS_PROMPT_VERSION
                  : CONTACT_GENERAL_PROMPT_VERSION),
              systemPrompt:
                body.custom_prompt?.trim() ||
                promptTextFor(
                  body.base_prompt_version ||
                    (recipeType === 'latest_status'
                      ? CONTACT_LATEST_STATUS_PROMPT_VERSION
                      : CONTACT_GENERAL_PROMPT_VERSION),
                  recipeType
                ),
            },
          },
          body.source_mode,
          toSourceConfig(body.source_config)
        )
        if (!preview) return reply.status(404).send({ error: 'Contact not found' })
        return reply.status(200).send(preview)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to preview contact knowledge')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to preview contact knowledge',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/session',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        if (!userId) return reply.status(401).send({ error: 'Unauthorized: No user ID' })
        await getOrCreateUserPreferences(userId)
        const session = await writePreferenceSibling(getDatabase(), userId, 'knowledge_lab_session', raw => {
          const scrubbed = scrubKnowledgeLabSession(raw)
          return { changed: scrubbed.changed, value: scrubbed.session }
        })
        return reply.status(200).send({ session })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load knowledge lab session')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load session' })
      }
    }
  )

  fastify.put(
    '/api/knowledge-lab/session',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        if (!userId) return reply.status(401).send({ error: 'Unauthorized: No user ID' })
        const body = sessionStateSchema.parse(request.body)
        await getOrCreateUserPreferences(userId)
        const sanitizedSession = normalizeSessionState(body as Record<string, unknown>)
        if (!sanitizedSession) throw new Error('Invalid knowledge lab session')
        const session = await writePreferenceSibling(getDatabase(), userId, 'knowledge_lab_session', () => ({
          changed: true, value: sanitizedSession,
        }))
        return reply.status(200).send({ session })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to save knowledge lab session')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to save session' })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/recipes',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const query = recipeListQuerySchema.parse(request.query)
        const recipes = await getKnowledgeLabService().listRecipes(
          tenantId,
          query.entity_type,
          query.recipe_type,
          userId
        )
        return reply.status(200).send({ recipes })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list knowledge recipes')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to list recipes' })
      }
    }
  )

  fastify.get(
    '/api/knowledge-lab/source-recipes',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const query = sourceRecipeListQuerySchema.parse(request.query)
        const recipes = await getKnowledgeLabService().listSourceRecipes(
          tenantId,
          query.entity_type,
          userId
        )
        return reply.status(200).send({ recipes })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to list source recipes')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to list source recipes' })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/recipes',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const body = recipeCreateSchema.parse(request.body)
        const recipe = await getKnowledgeLabService().createRecipe({
          tenantId,
          userId,
          entityType: body.entity_type,
          recipeType: body.recipe_type,
          name: body.name,
          description: body.description || null,
          isPersonal: body.is_personal ?? true,
          basePromptVersion: body.base_prompt_version,
          customPrompt: body.custom_prompt || null,
          selectedModel: body.selected_model || null,
          sourceGroups: body.source_groups,
          contextCaps: body.context_caps || {},
          itemOverrides: body.item_overrides || {},
          notes: body.notes || null,
        })
        return reply.status(201).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to create knowledge recipe')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to create recipe' })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/source-recipes',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const body = sourceRecipeCreateSchema.parse(request.body)
        const recipe = await getKnowledgeLabService().createSourceRecipe({
          tenantId,
          userId,
          entityType: body.entity_type,
          name: body.name,
          description: body.description || null,
          isPersonal: body.is_personal ?? true,
          sourceGroups: body.source_groups || {},
          contextCaps: body.context_caps || {},
          itemOverrides: body.item_overrides || {},
          rules: body.rules || {},
          notes: body.notes || null,
        })
        return reply.status(201).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to create source recipe')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to create source recipe',
        })
      }
    }
  )

  fastify.patch(
    '/api/knowledge-lab/recipes/:id',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const body = recipePatchSchema.parse(request.body)
        const recipe = await getKnowledgeLabService().updateRecipe(tenantId, params.id, userId, {
          name: body.name,
          description: body.description,
          basePromptVersion: body.base_prompt_version,
          customPrompt: body.custom_prompt,
          selectedModel: body.selected_model,
          sourceGroups: body.source_groups,
          contextCaps: body.context_caps,
          itemOverrides: body.item_overrides,
          notes: body.notes,
        })
        if (!recipe) return reply.status(404).send({ error: 'Recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to update knowledge recipe')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to update recipe' })
      }
    }
  )

  fastify.patch(
    '/api/knowledge-lab/source-recipes/:id',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const body = sourceRecipePatchSchema.parse(request.body)
        const recipe = await getKnowledgeLabService().updateSourceRecipe(
          tenantId,
          params.id,
          userId,
          {
            name: body.name,
            description: body.description,
            sourceGroups: body.source_groups,
            contextCaps: body.context_caps,
            itemOverrides: body.item_overrides,
            rules: body.rules,
            notes: body.notes,
          }
        )
        if (!recipe) return reply.status(404).send({ error: 'Source recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to update source recipe')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to update source recipe',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/recipes/:id/promote',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const recipe = await getKnowledgeLabService().promoteRecipe(tenantId, params.id)
        if (!recipe) return reply.status(404).send({ error: 'Recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to promote knowledge recipe')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to promote recipe' })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/source-recipes/:id/promote',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const recipe = await getKnowledgeLabService().promoteSourceRecipe(tenantId, params.id)
        if (!recipe) return reply.status(404).send({ error: 'Source recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to promote source recipe')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to promote source recipe',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/recipes/:id/archive',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const recipe = await getKnowledgeLabService().archiveRecipe(tenantId, params.id, userId)
        if (!recipe) return reply.status(404).send({ error: 'Recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to archive knowledge recipe')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to archive recipe' })
      }
    }
  )

  fastify.post(
    '/api/knowledge-lab/source-recipes/:id/archive',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = resolveLabsTenantId(request)
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = recipeIdParamsSchema.parse(request.params)
        const recipe = await getKnowledgeLabService().archiveSourceRecipe(
          tenantId,
          params.id,
          userId
        )
        if (!recipe) return reply.status(404).send({ error: 'Source recipe not found' })
        return reply.status(200).send({ recipe })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to archive source recipe')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to archive source recipe',
        })
      }
    }
  )
}
