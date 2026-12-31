/**
 * Search Routes
 *
 * Provides web search functionality using Brave Search API or Serper.dev
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { searchService, SearchError } from '../services/SearchService'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { activeContactPredicate, containsPattern } from '../services/contacts/read/selection/predicate'

// ============================================================================
// Schemas
// ============================================================================

const searchRequestSchema = z.object({
  query: z.string().min(1),
  provider: z.enum(['brave', 'serper', 'auto']).optional(),
  limit: z.number().min(1).max(20).optional(),
  offset: z.number().min(0).optional(),
  country: z.string().optional(),
  language: z.string().optional(),
  freshness: z.enum(['p', 'pw', 'pm', 'py', 'd', 'w', 'm', 'y']).optional(),
})

const recordTypes = ['contact', 'company', 'project', 'initiative', 'task'] as const
const recordSearchSchema = z.object({
  q: z.string().trim().max(200).default(''),
  types: z.string().optional().transform(value => value === undefined ? [...recordTypes] : value.split(',').map(v => v.trim()))
    .pipe(z.array(z.enum(recordTypes)).min(1)).transform(value => [...new Set(value)]),
  limit: z.coerce.number().int().min(1).max(20).default(20),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
}).strict()

type RecordSearchItem = { type: typeof recordTypes[number]; id: string; name: string; extra: string | null }

/** User-facing record picker. All branches keep their normal RLS and tenant/lifecycle scope. */
export function recordPickerQuery(tenantId: string, input: z.infer<typeof recordSearchSchema>) {
  const records = {
    contact: sql`SELECT 'contact'::text AS type, c.id,
      coalesce(nullif(btrim(concat_ws(' ', nullif(btrim(c.first_name), ''), nullif(btrim(c.last_name), ''))), ''), mail.email, '') AS name,
      coalesce((SELECT company.name FROM public.contact_company cc
        JOIN public.company company ON company.id=cc.company_id AND company.tenant_id=cc.tenant_id
          AND company.deleted_at IS NULL
        WHERE cc.contact_id=c.id AND cc.tenant_id=c.tenant_id AND cc.is_current=true
        ORDER BY cc.is_primary DESC NULLS LAST, cc.id LIMIT 1),
        mail.email) AS extra
      FROM public.contact c
      LEFT JOIN LATERAL (SELECT coalesce(
        (SELECT channel.value_raw FROM public.contact_channel_link channel
          WHERE channel.person_id=c.id AND channel.tenant_id=c.tenant_id
            AND channel.type='email' AND channel.valid_to IS NULL
          ORDER BY channel.is_primary DESC, channel.id LIMIT 1),
        CASE WHEN jsonb_typeof(c.contacts->'email')='string' THEN nullif(c.contacts->>'email', '') END) AS email
      ) mail ON true
      WHERE c.tenant_id=${tenantId}::uuid AND ${activeContactPredicate('c')}`,
    company: sql`SELECT 'company'::text AS type, c.id, c.name,
      coalesce(nullif(c.website, ''), nullif(c.industry, '')) AS extra
      FROM public.company c WHERE c.tenant_id=${tenantId}::uuid AND c.deleted_at IS NULL`,
    // Schema V1 project has no deleted_at; match ProjectService.list's tenant/RLS scope.
    project: sql`SELECT 'project'::text AS type, p.id, p.name, coalesce(company.name, p.status) AS extra
      FROM public.project p LEFT JOIN public.company company
        ON company.id=p.company_id AND company.tenant_id=p.tenant_id AND company.deleted_at IS NULL
      WHERE p.tenant_id=${tenantId}::uuid`,
    initiative: sql`SELECT 'initiative'::text AS type, i.id, i.name, coalesce(nullif(i.code, ''), i.status) AS extra
      FROM public.initiative i WHERE i.tenant_id=${tenantId}::uuid AND i.archived_at IS NULL`,
    task: sql`SELECT 'task'::text AS type, t.id, t.title AS name, coalesce(board.name, project.name, t.status) AS extra
      FROM public.task t LEFT JOIN public.project project
        ON project.id=t.project_id AND project.tenant_id=t.tenant_id
      LEFT JOIN public.task_board board ON board.id=t.board_id AND board.tenant_id=t.tenant_id AND board.archived_at IS NULL
      WHERE t.tenant_id=${tenantId}::uuid AND t.deleted_at IS NULL`,
  }
  const pattern = containsPattern(input.q)
  return sql<RecordSearchItem>`SELECT type, id, name, extra FROM (
    ${sql.join(input.types.map(type => records[type]), sql` UNION ALL `)}
  ) records WHERE name ILIKE ${pattern} OR coalesce(extra, '') ILIKE ${pattern}
    ORDER BY CASE WHEN lower(name)=lower(${input.q}) THEN 0
      WHEN name ILIKE ${pattern.slice(1)} THEN 1 ELSE 2 END,
      lower(name), type, id LIMIT ${input.limit + 1} OFFSET ${input.offset}`
}

// ============================================================================
// Routes
// ============================================================================

export async function searchRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/api/search/records', {
    preHandler: [requireAuth],
    schema: {
      tags: ['Search'], summary: 'Visible workspace records for pickers',
      querystring: { type: 'object', additionalProperties: false, properties: {
        q: { type: 'string', maxLength: 200 }, types: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      } },
      response: { 200: { type: 'object', required: ['items', 'has_more', 'next_offset'], properties: {
        items: { type: 'array', maxItems: 20, items: { type: 'object',
          required: ['type', 'id', 'ref', 'name', 'extra'], properties: {
            type: { type: 'string', enum: [...recordTypes] }, id: { type: 'string' },
            ref: { type: 'string' }, name: { type: 'string' }, extra: { type: ['string', 'null'] },
          } } },
        has_more: { type: 'boolean' }, next_offset: { type: ['integer', 'null'] },
      } } },
    },
  }, async (request, reply) => {
    const tenantId = request.tenantId, userId = request.user?.id
    if (!tenantId || !userId) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = recordSearchSchema.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid record search', details: parsed.error.issues })
    const { rows } = await recordPickerQuery(tenantId, parsed.data).execute(getDatabase())
    const page = rows.slice(0, parsed.data.limit)
    const hasMore = rows.length > parsed.data.limit
    return { items: page.map(row => ({ ...row, ref: `${row.type === 'contact' ? 'person' : row.type}:${row.id}` })),
      has_more: hasMore, next_offset: hasMore ? parsed.data.offset + page.length : null }
  })

  /**
   * GET /api/search
   *
   * Perform web search using the configured provider
   */
  fastify.get(
    '/api/search',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Web search',
        description: 'Search the web using Brave Search API or Serper.dev',
        tags: ['Search'],
        querystring: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
            provider: {
              type: 'string',
              enum: ['brave', 'serper', 'auto'],
              description: 'Search provider (defaults to the effective tenant policy)',
            },
            limit: { type: 'number', minimum: 1, maximum: 20, default: 10 },
            offset: { type: 'number', minimum: 0, default: 0 },
            country: { type: 'string', description: 'Subject country (otherwise workspace locale)' },
            language: {
              type: 'string',
              description: 'Language code (e.g., en, de)',
            },
            freshness: {
              type: 'string',
              enum: ['p', 'pw', 'pm', 'py', 'd', 'w', 'm', 'y'],
              description: 'Time filter: p=past day, pw=past week, pm=past month, py=past year',
            },
          },
          required: ['query'],
        },
        response: {
          200: {
            description: 'Search results',
            type: 'object',
            properties: {
              results: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    url: { type: 'string' },
                    snippet: { type: 'string' },
                    content: { type: 'string', description: 'Full page content (Serper only)' },
                    search_scope: { type: 'string', enum: ['country', 'global'] },
                    search_country: { type: ['string', 'null'] },
                  },
                },
              },
              provider: { type: 'string', enum: ['brave', 'serper'] },
              queryTime: { type: 'number' },
              locale: { type: 'object', additionalProperties: true },
              search_passes: { type: 'array', items: { type: 'object', additionalProperties: true } },
              knowledgeGraph: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string' },
                },
              },
              answerBox: {
                type: 'object',
                properties: {
                  answer: { type: 'string' },
                  snippet: { type: 'string' },
                  title: { type: 'string' },
                },
              },
            },
          },
          400: {
            description: 'Bad request',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          500: {
            description: 'Search provider error',
            type: 'object',
            properties: {
              error: { type: 'string' },
              provider: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        // Validate query parameters
        const params = searchRequestSchema.parse(request.query)

        const userId = request.user?.id
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        fastify.log.info(
          { query: params.query, provider: params.provider, userId, tenantId },
          'Web search request'
        )

        // Perform search with explicit tenant context so policy and keys cannot
        // bleed across requests handled by the same process.
        const result = await searchService.search(
          {
            query: params.query,
            provider: params.provider,
            limit: params.limit,
            offset: params.offset,
            country: params.country,
            language: params.language,
            freshness: params.freshness,
          },
          { tenantId, userId }
        )

        fastify.log.info(
          { resultCount: result.results.length, provider: result.provider },
          'Web search completed'
        )

        return reply.status(200).send(result)
      } catch (error) {
        fastify.log.error({ error }, 'Search request failed')

        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid request parameters',
            details: error.issues,
          })
        }

        if (error instanceof SearchError) {
          return reply.status(500).send({
            error: error.message,
            provider: error.provider,
          })
        }

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Unknown error occurred',
        })
      }
    }
  )

  /**
   * GET /api/search/providers
   *
   * List configured search providers and the default provider
   */
  fastify.get(
    '/api/search/providers',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Get search providers',
        description: 'List configured search providers and the default provider without testing connections',
        tags: ['Search'],
        response: {
          200: {
            description: 'Available providers',
            type: 'object',
            properties: {
              available: {
                type: 'array',
                items: {
                  type: 'string',
                  enum: ['brave', 'serper'],
                },
              },
              default: { type: 'string', enum: ['brave', 'serper', 'auto'] },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = request.user?.id
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        const context = { tenantId, userId }
        const availableProviders = await searchService.getAvailableProviders(context)
        const defaultProvider = (await searchService.resolveTenantPolicy(tenantId)).provider

        return reply.status(200).send({
          available: availableProviders,
          default: defaultProvider,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to get provider status')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to get provider status',
        })
      }
    }
  )

  /**
   * POST /api/search/test
   *
   * Test connection to a specific search provider
   */
  fastify.post(
    '/api/search/test',
    {
      preHandler: [requireAuth],
      schema: {
        summary: 'Test search provider',
        description: 'Test connection to a specific search provider',
        tags: ['Search'],
        body: {
          type: 'object',
          properties: {
            provider: {
              type: 'string',
              enum: ['brave', 'serper'],
            },
          },
          required: ['provider'],
        },
        response: {
          200: {
            description: 'Test result',
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              provider: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { provider } = request.body as { provider: 'brave' | 'serper' }

        const userId = request.user?.id
        const tenantId = request.tenantId || request.user?.tenant_id
        if (!tenantId) {
          return reply.status(400).send({ error: 'Active tenant is required' })
        }

        fastify.log.info({ provider, userId, hasUser: !!request.user }, 'Test connection request')

        const success = await searchService.testProvider(provider, { tenantId, userId })

        return reply.status(200).send({
          success,
          provider,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Provider test failed')

        return reply.status(500).send({
          success: false,
          error: error instanceof Error ? error.message : 'Test failed',
        })
      }
    }
  )
}
