import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import {
  EmailGateSettingsRevisionConflictError,
  mutateEmailGateSettings,
} from '../services/EmailGateSettingsMutationService'
import { OperationError } from '../utils/errors'

export const MAIL_ROUTINE_SETTING_KEY = 'mail_routine'
export const MAIL_ROUTINE_EDITOR_LOCATION = '/automations?process=mail.routine'

export interface MailRoutineSettings {
  text: string
  enabled: boolean
  /** Owner decision E5: drafts first appear in Work results; mailbox export is explicit. */
  draft_target: 'work_results'
  updated_at: string | null
}

export function normalizeMailRoutineSettings(value: unknown): MailRoutineSettings {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    text: typeof record.text === 'string' ? record.text : '',
    enabled: record.enabled === true,
    draft_target: 'work_results',
    updated_at:
      typeof record.updated_at === 'string' && Number.isFinite(Date.parse(record.updated_at))
        ? record.updated_at
        : null,
  }
}

export function mailRoutineSettingsRevision(settings: MailRoutineSettings): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}

function authority(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  return tenantId && userId ? { tenantId, userId } : null
}

const patchSchema = z
  .object({
    expected_revision: z.string().regex(/^[a-f0-9]{64}$/),
    text: z.string().max(12000).optional(),
    enabled: z.boolean().optional(),
    draft_target: z.literal('work_results').optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.text !== undefined || value.enabled !== undefined || value.draft_target !== undefined
  )

function envelope(settings: MailRoutineSettings) {
  return {
    settings,
    revision: mailRoutineSettingsRevision(settings),
    editor_location: MAIL_ROUTINE_EDITOR_LOCATION,
    legacy_triage: { status: 'legacy', editor_location: '/settings/inbound-email' },
  }
}

/** Stores the acting user's instruction only; saving never schedules or reprocesses mail. */
export async function mailRoutineSettingsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/users/settings/mail-routine',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request)
      if (!actor) return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
      const row = await getDatabase()
        .selectFrom('user_settings')
        .select('value')
        .where('tenant_id', '=', actor.tenantId)
        .where('user_id', '=', actor.userId)
        .where('key', '=', MAIL_ROUTINE_SETTING_KEY)
        .executeTakeFirst()
      return reply.send(envelope(normalizeMailRoutineSettings(row?.value)))
    }
  )
  fastify.patch(
    '/api/users/settings/mail-routine',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const actor = authority(request)
      if (!actor) return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
      const parsed = patchSchema.safeParse(request.body)
      if (!parsed.success)
        return reply
          .status(400)
          .send({ error: 'Invalid mail routine settings', code: 'MAIL_ROUTINE_SETTINGS_INVALID' })
      const { expected_revision: expectedRevision, ...patch } = parsed.data
      try {
        const settings = await mutateEmailGateSettings<MailRoutineSettings>({
          db: getDatabase(),
          ...actor,
          settingsKey: MAIL_ROUTINE_SETTING_KEY,
          expectedRevision,
          settings: { ...patch, updated_at: new Date().toISOString() },
          normalizeSettings: normalizeMailRoutineSettings,
          getEffectiveSettings: (value) => value,
          getConfigHash: mailRoutineSettingsRevision,
          validateSettings: (value) => {
            if (value.enabled && !value.text.trim())
              throw new OperationError(
                'An enabled mail routine requires an instruction.',
                'MAIL_ROUTINE_INSTRUCTION_REQUIRED',
                400
              )
          },
        })
        return reply.send(envelope(settings))
      } catch (error) {
        if (error instanceof EmailGateSettingsRevisionConflictError)
          return reply
            .status(409)
            .send({
              error: 'Mail routine settings changed. Reload before saving.',
              code: 'MAIL_ROUTINE_SETTINGS_STALE',
            })
        if (error instanceof OperationError)
          return reply.status(error.statusCode).send({ error: error.message, code: error.code })
        throw error
      }
    }
  )
}
