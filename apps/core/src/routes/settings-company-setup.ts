import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import {
  CompanySetupSettingsError,
  companySetupSettingsService,
  isCompanySetupRevisionConflict,
} from '../services/CompanySetupSettingsService'
import type { CompanySetupEffectiveSettings } from '../services/CompanySetupSettingsService'

const flagsSchema = z
  .object({
    website: z.boolean(),
    email: z.boolean(),
    attachments_files: z.boolean(),
    notes: z.boolean(),
  })
  .strict()
const writesSchema = z
  .object({
    fill_empty_directly: z.boolean(),
    propose_changes: z.boolean(),
  })
  .strict()
const updateSchema = z.discriminatedUnion('operation', [
  z
    .object({
      expected_revision: z.number().int().nonnegative(),
      operation: z.literal('set'),
      instruction: z.string().trim().min(1).max(12_000),
      sources: flagsSchema,
      writes: writesSchema,
    })
    .strict(),
  z
    .object({
      expected_revision: z.number().int().nonnegative(),
      operation: z.literal('reset'),
    })
    .strict(),
])

function authority(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!userId || !tenantId) {
    reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return null
  }
  return { userId, tenantId }
}

export interface CompanySetupSettingsRouteService {
  update(input: {
    tenantId: string
    userId: string
    expectedRevision: number
    operation: 'set' | 'reset'
    instruction?: string
    sources?: z.infer<typeof flagsSchema>
    writes?: z.infer<typeof writesSchema>
  }): Promise<CompanySetupEffectiveSettings>
}

export async function settingsCompanySetupRoutes(
  fastify: FastifyInstance,
  options: { service?: CompanySetupSettingsRouteService } = {}
): Promise<void> {
  const service = options.service ?? companySetupSettingsService
  fastify.put(
    '/api/settings/company-setup',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const parsed = updateSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid Company Setup settings payload',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        })
      }
      try {
        return reply.send(
          await service.update({
            tenantId: actor.tenantId,
            userId: actor.userId,
            expectedRevision: parsed.data.expected_revision,
            operation: parsed.data.operation,
            ...('instruction' in parsed.data
              ? {
                  instruction: parsed.data.instruction,
                  sources: parsed.data.sources,
                  writes: parsed.data.writes,
                }
              : {}),
          })
        )
      } catch (error) {
        if (isCompanySetupRevisionConflict(error)) {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Company Setup settings changed',
            code: 'COMPANY_SETUP_SETTINGS_REVISION_CONFLICT',
          })
        }
        if (error instanceof CompanySetupSettingsError) {
          return reply.status(400).send({ error: error.message, code: error.code })
        }
        throw error
      }
    }
  )
}
