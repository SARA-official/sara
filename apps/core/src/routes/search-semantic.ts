/**
 * Semantic Search Routes
 *
 * Provides vector similarity search using pgvector and OpenAI embeddings
 * Part of the RAG (Retrieval-Augmented Generation) system
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { getKnowledgeFragmentService } from '../services/KnowledgeFragmentService'
import { getKnowledgeRetrievalService } from '../services/KnowledgeRetrievalService'
import { getLegacyKnowledgeFragmentCompatibilityService } from '../services/LegacyKnowledgeFragmentCompatibilityService'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { redactSensitiveErrorMessage, redactSensitiveForLog } from '../services/logging/SensitiveLogRedaction'

// ============================================================================
// Schemas
// ============================================================================

const semanticSearchRequestSchema = z.object({
  query: z.string().min(1),
  limit: z.number().min(1).max(50).optional(),
  threshold: z.number().min(0).max(1).optional(),
  scope: z.enum(['global', 'contact', 'project', 'interaction']).optional(),
  reference_id: z.string().uuid().optional(),
  boost_importance: z.boolean().optional(),
  embedding_tier: z.enum(['primary', 'detail']).optional(),
})

const createFragmentSchema = z.object({
  scope: z.enum(['global', 'contact', 'project', 'interaction']),
  reference_id: z.string().uuid().optional(),
  content: z.string().min(1),
  importance_score: z.number().min(0).max(1).optional(),
  source: z.enum(['doc', 'ai_proposal', 'manual']),
})

const updateFragmentSchema = z.object({
  content: z.string().min(1).optional(),
  importance_score: z.number().min(0).max(1).optional(),
})

// ============================================================================
// Routes
// ============================================================================

export async function semanticSearchRoutes(fastify: FastifyInstance): Promise<void> {
  /**
   * GET /api/search/semantic
   *
   * Perform semantic search using vector similarity
   */
  fastify.get(
    '/api/search/semantic',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        querystring: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
            limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
            threshold: {
              type: 'number',
              minimum: 0,
              maximum: 1,
              default: 0.7,
              description: 'Minimum similarity score',
            },
            scope: {
              type: 'string',
              enum: ['global', 'contact', 'project', 'interaction'],
              description: 'Filter by knowledge scope',
            },
            reference_id: { type: 'string', description: 'Filter by reference ID' },
            boost_importance: {
              type: 'boolean',
              default: true,
              description: 'Boost results by importance score',
            },
            embedding_tier: {
              type: 'string',
              enum: ['primary', 'detail'],
              description: 'Choose primary local vectors or on-demand detail vectors',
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
                    fragment: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        scope: { type: 'string' },
                        reference_id: { type: 'string', nullable: true },
                        content: { type: 'string' },
                        importance_score: { type: 'number' },
                        source: { type: 'string' },
                        usage_count: { type: 'number' },
                        created_at: { type: 'string', format: 'date-time' },
                      },
                    },
                    similarity: { type: 'number', description: 'Cosine similarity score (0-1)' },
                  },
                },
              },
              total: { type: 'integer', description: 'Returned page count, not the full matching population' },
              coverage: { type: 'object', additionalProperties: true },
              query_time: { type: 'number', description: 'Query execution time in milliseconds' },
            },
          },
          400: {
            description: 'Bad request',
            type: 'object',
            properties: {
              error: { type: 'string' },
              details: { type: 'object' },
            },
          },
          500: {
            description: 'Server error',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const startTime = Date.now()
      const stageTimingsMs: Record<string, number> = {}

      try {
        // Get tenant ID from session
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        // Validate query parameters
        const params = semanticSearchRequestSchema.parse(request.query)

        fastify.log.info(
          { query: params.query, scope: params.scope, threshold: params.threshold },
          'Semantic search request'
        )

        const retrieval = await getKnowledgeRetrievalService().retrieve({
          tenantId,
          userId: request.user?.id || null,
          query: params.query,
          entityFilters:
            params.scope && params.reference_id
              ? [
                  {
                    entityType:
                      params.scope === 'contact'
                        ? 'contact'
                        : params.scope === 'project'
                          ? 'project'
                          : params.scope === 'interaction'
                            ? 'interaction'
                            : 'global',
                    entityId: params.reference_id,
                  },
                ]
              : undefined,
          maxResults: params.limit,
          consumerType: 'semantic_search',
          embeddingTier: params.embedding_tier,
          stageTimingsMs,
        })

        const results = retrieval.results.map((result) => ({
          fragment: {
            id:
              result.source === 'legacy_fragment'
                ? String(result.metadata.legacy_fragment_id || result.knowledgeRecordId)
                : result.knowledgeRecordId,
            scope: params.scope || (result.metadata.legacy_scope as string) || 'global',
            reference_id: params.reference_id || undefined,
            content: result.summaryLong || result.summaryShort || result.title || '',
            importance_score: result.importanceScore ?? 0.5,
            source:
              result.source === 'legacy_fragment'
                ? (result.metadata.legacy_source as string) || 'manual'
                : 'manual',
            usage_count: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          similarity: Number(result.fusedScore.toFixed(4)),
        }))

        const queryTime = Date.now() - startTime

        stageTimingsMs.route = queryTime
        reply.header('Server-Timing', Object.entries(stageTimingsMs)
          .map(([stage, ms]) => `semantic_${stage};dur=${ms}`).join(', '))
        request.log.info({ resultCount: results.length, queryTime, stageTimingsMs }, 'Semantic search completed')

        return reply.status(200).send({
          results,
          total: results.length,
          coverage: retrieval.coverage,
          query_time: queryTime,
          trace_id: retrieval.traceId,
        })
      } catch (error) {
        request.log.error({ error: redactSensitiveForLog(error) }, 'Semantic search request failed')

        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid request parameters',
            details: error.issues,
          })
        }

        return reply.status(500).send({
          error: error instanceof Error ? redactSensitiveErrorMessage(error) : 'Unknown error occurred',
        })
      }
    }
  )

  /**
   * POST /api/search/semantic/fragment
   *
   * Create a new knowledge fragment with embedding
   */
  fastify.post(
    '/api/search/semantic/fragment',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        body: {
          type: 'object',
          properties: {
            scope: { type: 'string', enum: ['global', 'contact', 'project', 'interaction'] },
            reference_id: { type: 'string', description: 'Reference ID for scoped fragments' },
            content: { type: 'string', minLength: 1 },
            importance_score: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
            source: { type: 'string', enum: ['doc', 'ai_proposal', 'manual'] },
          },
          required: ['scope', 'content', 'source'],
        },
        response: {
          201: {
            description: 'Fragment created',
            type: 'object',
            properties: {
              id: { type: 'string' },
              scope: { type: 'string' },
              content: { type: 'string' },
              importance_score: { type: 'number' },
              created_at: { type: 'string', format: 'date-time' },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        const body = createFragmentSchema.parse(request.body)

        fastify.log.info(
          { scope: body.scope, contentLength: body.content.length },
          'Creating knowledge fragment'
        )

        const knowledgeService = getKnowledgeFragmentService()
        const fragment = await knowledgeService.create({
          ...body,
          tenant_id: tenantId,
        })
        await getLegacyKnowledgeFragmentCompatibilityService().mirrorFragment(
          fragment,
          request.user?.id || null
        )

        fastify.log.info({ fragmentId: fragment.id }, 'Knowledge fragment created')

        return reply.status(201).send({
          id: fragment.id,
          scope: fragment.scope,
          content: fragment.content,
          importance_score: fragment.importance_score,
          created_at: fragment.created_at,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to create knowledge fragment')

        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid request body',
            details: error.issues,
          })
        }

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to create fragment',
        })
      }
    }
  )

  /**
   * GET /api/search/semantic/fragment/:id
   *
   * Get a knowledge fragment by ID
   */
  fastify.get(
    '/api/search/semantic/fragment/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        response: {
          200: {
            description: 'Fragment details',
            type: 'object',
            properties: {
              id: { type: 'string' },
              scope: { type: 'string' },
              reference_id: { type: 'string', nullable: true },
              content: { type: 'string' },
              importance_score: { type: 'number' },
              source: { type: 'string' },
              usage_count: { type: 'number' },
              last_used_at: { type: 'string', format: 'date-time', nullable: true },
              created_at: { type: 'string', format: 'date-time' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
          404: {
            description: 'Fragment not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        const { id } = request.params as { id: string }

        const knowledgeService = getKnowledgeFragmentService()
        const fragment = await knowledgeService.getById(id, tenantId)

        if (!fragment) {
          return reply.status(404).send({ error: 'Fragment not found' })
        }

        return reply.status(200).send(fragment)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to get knowledge fragment')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to get fragment',
        })
      }
    }
  )

  /**
   * PATCH /api/search/semantic/fragment/:id
   *
   * Update a knowledge fragment
   */
  fastify.patch(
    '/api/search/semantic/fragment/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        body: {
          type: 'object',
          properties: {
            content: { type: 'string', minLength: 1 },
            importance_score: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
        response: {
          200: {
            description: 'Fragment updated',
            type: 'object',
            properties: {
              id: { type: 'string' },
              content: { type: 'string' },
              importance_score: { type: 'number' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
          404: {
            description: 'Fragment not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        const { id } = request.params as { id: string }
        const body = updateFragmentSchema.parse(request.body)

        fastify.log.info({ fragmentId: id }, 'Updating knowledge fragment')

        const knowledgeService = getKnowledgeFragmentService()
        const fragment = await knowledgeService.update(id, tenantId, body)

        if (!fragment) {
          return reply.status(404).send({ error: 'Fragment not found' })
        }
        await getLegacyKnowledgeFragmentCompatibilityService().mirrorFragment(
          fragment,
          request.user?.id || null
        )

        fastify.log.info({ fragmentId: id }, 'Knowledge fragment updated')

        return reply.status(200).send({
          id: fragment.id,
          content: fragment.content,
          importance_score: fragment.importance_score,
          updated_at: fragment.updated_at,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to update knowledge fragment')

        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid request body',
            details: error.issues,
          })
        }

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to update fragment',
        })
      }
    }
  )

  /**
   * DELETE /api/search/semantic/fragment/:id
   *
   * Delete a knowledge fragment
   */
  fastify.delete(
    '/api/search/semantic/fragment/:id',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        response: {
          200: {
            description: 'Fragment deleted',
            type: 'object',
            properties: {
              success: { type: 'boolean' },
            },
          },
          404: {
            description: 'Fragment not found',
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        const { id } = request.params as { id: string }

        fastify.log.info({ fragmentId: id }, 'Deleting knowledge fragment')

        const knowledgeService = getKnowledgeFragmentService()
        const deleted = await knowledgeService.delete(id, tenantId)

        if (!deleted) {
          return reply.status(404).send({ error: 'Fragment not found' })
        }
        await getLegacyKnowledgeFragmentCompatibilityService().removeFragment(tenantId, id)

        fastify.log.info({ fragmentId: id }, 'Knowledge fragment deleted')

        return reply.status(200).send({ success: true })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to delete knowledge fragment')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to delete fragment',
        })
      }
    }
  )

  /**
   * GET /api/search/semantic/stats
   *
   * Get knowledge fragment statistics
   */
  fastify.get(
    '/api/search/semantic/stats',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Search', 'RAG'],
        response: {
          200: {
            description: 'Statistics',
            type: 'object',
            properties: {
              total_fragments: { type: 'integer' },
              total_usage: { type: 'integer' },
              by_scope: {
                type: 'object',
                properties: {
                  global: { type: 'integer' },
                  contact: { type: 'integer' },
                  project: { type: 'integer' },
                  interaction: { type: 'integer' },
                },
              },
              by_source: {
                type: 'object',
                properties: {
                  doc: { type: 'integer' },
                  ai_proposal: { type: 'integer' },
                  manual: { type: 'integer' },
                },
              },
            },
          },
        },
      } as any,
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) {
          return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        }

        const knowledgeService = getKnowledgeFragmentService()
        const stats = await knowledgeService.getStats(tenantId)

        return reply.status(200).send({
          total_fragments: stats.totalFragments,
          total_usage: stats.totalUsage,
          by_scope: stats.byScope,
          by_source: stats.bySource,
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to get statistics')

        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to get statistics',
        })
      }
    }
  )
}
