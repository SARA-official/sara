/**
 * Tenant Search Settings Routes
 *
 * API endpoints for managing tenant search provider preferences
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceSearchManage,
  workspaceCapabilityGranted,
} from '../middleware/settingsCapabilities'
import { getDatabase } from '../config/database'
import {
  SEARCH_LOCALE_SETTING_KEY,
  searchService,
  type SearchLocaleSetting,
} from '../services/SearchService'
import { tenantApiKeyService } from '../services/TenantApiKeyService'
import { tenantSettingsService } from '../services/TenantSettingsService'

// ============================================================================
// Schemas
// ============================================================================

const searchSettingsSchema = z.object({
  provider: z.enum(['brave', 'serper', 'auto']),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/),
  language: z.string().trim().min(2).max(12),
  api_key: z.string().optional(),
  brave_api_key: z.string().optional(),
  serper_api_key: z.string().optional(),
})

// ============================================================================
// Routes
// ============================================================================

export async function searchSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  /**
   * GET /api/users/settings/search
   *
   * Get tenant search settings
   */
  fastify.get(
    '/api/users/settings/search',
    {
      preHandler: [requireAuth, requireWorkspaceSearchManage],
      schema: {
        summary: 'Get search settings',
        description: 'Get tenant search provider policy and API key readiness',
        tags: ['User Settings', 'Search'],
        response: {
          200: {
            description: 'Search settings',
            type: 'object',
            additionalProperties: false,
            properties: {
              provider: {
                type: 'string',
                enum: ['brave', 'serper', 'auto'],
              },
              country: { type: 'string' },
              language: { type: 'string' },
              country_source: { type: 'string', enum: ['caller', 'workspace', 'profile', 'default'] },
              language_source: { type: 'string', enum: ['caller', 'workspace', 'profile', 'default'] },
              effective_source: {
                type: 'string',
                enum: ['tenant_override', 'product_default'],
              },
              can_edit: { type: 'boolean' },
              has_api_key: { type: 'boolean' },
              has_api_keys: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  brave: { type: 'boolean' },
                  serper: { type: 'boolean' },
                },
              },
              key_preview: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  brave: { type: ['string', 'null'] },
                  serper: { type: ['string', 'null'] },
                },
              },
              provider_status: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  brave: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      connected: { type: 'boolean' },
                      source: { type: 'string', enum: ['tenant', 'none'] },
                      created_at: { type: ['string', 'null'] },
                    },
                  },
                  serper: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      connected: { type: 'boolean' },
                      source: { type: 'string', enum: ['tenant', 'none'] },
                      created_at: { type: ['string', 'null'] },
                    },
                  },
                },
              },
              available_providers: {
                type: 'array',
                items: {
                  type: 'string',
                  enum: ['brave', 'serper'],
                },
              },
            },
          },
          401: {
            description: 'Unauthorized',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        if (!userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const effectivePolicy = await searchService.resolveTenantPolicy(tenantId)
        const locale = await searchService.resolveSearchLocale({}, { tenantId, userId })
        const provider = effectivePolicy.provider

        const tenantKeys = await tenantApiKeyService.listTenantApiKeys(tenantId)
        const braveKey = tenantKeys.find((row) => row.provider_name === 'brave' && row.is_active)
        const serperKey = tenantKeys.find((row) => row.provider_name === 'serper' && row.is_active)

        const hasApiKeys = {
          brave: !!braveKey,
          serper: !!serperKey,
        }
        const keyPreview = {
          brave: braveKey?.masked_key || null,
          serper: serperKey?.masked_key || null,
        }
        const providerStatus = {
          brave: {
            connected: Boolean(braveKey),
            source: (braveKey ? 'tenant' : 'none') as 'tenant' | 'none',
            created_at: braveKey?.created_at || null,
          },
          serper: {
            connected: Boolean(serperKey),
            source: (serperKey ? 'tenant' : 'none') as 'tenant' | 'none',
            created_at: serperKey?.created_at || null,
          },
        }

        const availableProviders = await searchService.getAvailableProviders({ tenantId, userId })

        return reply.status(200).send({
          provider,
          country: locale.country,
          language: locale.language,
          country_source: locale.country_source,
          language_source: locale.language_source,
          effective_source: effectivePolicy.source,
          can_edit: workspaceCapabilityGranted(request, 'workspace.search_policy.manage'),
          has_api_key: Boolean(braveKey || serperKey),
          has_api_keys: hasApiKeys,
          key_preview: keyPreview,
          provider_status: providerStatus,
          available_providers: availableProviders,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to get search settings')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to get search settings',
        })
      }
    }
  )

  /**
   * PATCH /api/users/settings/search
   *
   * Update tenant search settings
   */
  fastify.patch(
    '/api/users/settings/search',
    {
      preHandler: [requireAuth, requireWorkspaceSearchManage],
      schema: {
        summary: 'Update search settings',
        description: 'Update tenant search provider policy and optionally API keys',
        tags: ['User Settings', 'Search'],
        body: {
          type: 'object',
          properties: {
            provider: {
              type: 'string',
              enum: ['brave', 'serper', 'auto'],
              description: 'Default search provider',
            },
            country: {
              type: 'string',
              pattern: '^[A-Za-z]{2}$',
              description: 'Workspace country used when a search does not specify the subject country.',
            },
            language: {
              type: 'string',
              minLength: 2,
              maxLength: 12,
              description: 'Workspace language used when a search does not specify a language.',
            },
            api_key: {
              type: 'string',
              description: 'Tenant API key (optional)',
            },
            brave_api_key: {
              type: 'string',
              description: 'Custom Brave API key (optional)',
            },
            serper_api_key: {
              type: 'string',
              description: 'Custom Serper API key (optional)',
            },
          },
        },
        response: {
          200: {
            description: 'Settings updated',
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              message: { type: 'string' },
            },
          },
          400: {
            description: 'Bad request',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          401: {
            description: 'Unauthorized',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        if (!userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const body = searchSettingsSchema.partial().safeParse(request.body)

        if (!body.success) {
          return reply.status(400).send({
            error: 'Invalid request body',
            details: body.error.issues,
          })
        }

        const { provider, country, language, api_key, brave_api_key, serper_api_key } = body.data
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'User tenant not found. Please contact support.' })
        }

        const upsertProviderKey = async (providerKey: 'brave' | 'serper', value: string) => {
          await tenantApiKeyService.createOrReplaceTenantApiKey({
            tenantId,
            actorId: userId,
            providerType: providerKey,
            providerName: providerKey,
            apiKey: value,
            baseUrl: providerKey === 'serper' ? 'https://google.serper.dev' : null,
          })
        }

        // Update provider preference if provided
        if (provider) {
          await tenantSettingsService.upsertSetting({
            tenantId,
            key: 'search_provider',
            value: { provider },
            actorId: userId,
            reason: 'tenant_search_provider_update',
            requestId: request.id,
          })
        }

        if (country !== undefined || language !== undefined) {
          const currentLocale =
            (await tenantSettingsService.getSetting<SearchLocaleSetting>(
              tenantId,
              SEARCH_LOCALE_SETTING_KEY
            )) ?? {}
          await tenantSettingsService.upsertSetting({
            tenantId,
            key: SEARCH_LOCALE_SETTING_KEY,
            value: {
              ...currentLocale,
              ...(country === undefined ? {} : { country }),
              ...(language === undefined ? {} : { language }),
            },
            actorId: userId,
            reason: 'tenant_search_locale_update',
            requestId: request.id,
          })
        }

        // Update API key if provided (encrypt it)
        if (brave_api_key && brave_api_key.trim()) {
          await upsertProviderKey('brave', brave_api_key.trim())
        }
        if (serper_api_key && serper_api_key.trim()) {
          await upsertProviderKey('serper', serper_api_key.trim())
        }

        // Legacy fallback: single API key still supported and mapped to selected provider.
        if (api_key && api_key.trim()) {
          const targetProvider: 'brave' | 'serper' = provider === 'serper' ? 'serper' : 'brave'
          await upsertProviderKey(targetProvider, api_key.trim())
        }

        fastify.log.info({ userId, provider }, 'Search settings updated')

        return reply.status(200).send({
          success: true,
          message: 'Search settings updated successfully',
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to update search settings')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to update search settings',
        })
      }
    }
  )

  /**
   * DELETE /api/users/settings/search/api-key
   *
   * Remove tenant search API key
   */
  fastify.delete(
    '/api/users/settings/search/api-key',
    {
      preHandler: [requireAuth, requireWorkspaceSearchManage],
      schema: {
        summary: 'Remove custom API key',
        description: 'Remove tenant search API key',
        tags: ['User Settings', 'Search'],
        querystring: {
          type: 'object',
          properties: {
            provider: {
              type: 'string',
              enum: ['brave', 'serper', 'all'],
            },
          },
        },
        response: {
          200: {
            description: 'API key removed',
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              message: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        if (!userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }
        const db = getDatabase()
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const query = request.query as { provider?: 'brave' | 'serper' | 'all' } | undefined
        const provider = query?.provider ?? 'all'

        if (provider === 'brave') {
          await db
            .deleteFrom('tenant_api_keys')
            .where('tenant_id', '=', tenantId)
            .where('provider_name', '=', 'brave')
            .execute()
        } else if (provider === 'serper') {
          await db
            .deleteFrom('tenant_api_keys')
            .where('tenant_id', '=', tenantId)
            .where('provider_name', '=', 'serper')
            .execute()
        } else {
          await db
            .deleteFrom('tenant_api_keys')
            .where('tenant_id', '=', tenantId)
            .where('provider_name', 'in', ['brave', 'serper'])
            .execute()
        }

        fastify.log.info({ userId }, 'Custom search API key removed')

        return reply.status(200).send({
          success: true,
          message: 'Tenant search API key removed.',
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to remove API key')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to remove API key',
        })
      }
    }
  )
}
