import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth, setProtectedResponseNoStore } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import {
  readOutboundGateSetting,
  writeOutboundGateSetting,
} from '../services/outbound/delivery/OutboundHardGateSettingService'

const modeSchema = z.object({ mode: z.enum(['off', 'own_addresses_only', 'normal', 'human_external']) }).strict()

function deny(request: FastifyRequest, reply: FastifyReply, reason: string) {
  request.log.warn({ event: 'outbound.gate.setting.denied', reason_code: reason,
    at_vienna: new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna' }),
    tenant_id: request.tenantId ?? null, user_id: request.user?.id ?? null },
  'Outbound mail gate may only be changed by a human Settings session')
  return reply.status(403).send({ error: 'Only a human Settings session may access the outbound mail gate', code: 'OUTBOUND_GATE_HUMAN_REQUIRED' })
}

async function rejectNonHumanCaller(request: FastifyRequest, reply: FastifyReply) {
  setProtectedResponseNoStore(reply)
  const actor = request.actorTypeHeader ?? request.headers['x-actor-type']
  const source = String(request.source ?? request.headers['x-source'] ?? '').toLowerCase()
  // These declarations can only DENY. They never grant identity/tenant/admin authority; actual
  // permission still comes from requireAuth and requireWorkspaceSettingsAdmin below.
  if (requestPresentsServiceRoleKey(request) || request.headers['x-service-role-key'])
    return deny(request, reply, 'service_key')
  if (actor === 'ai_employee' || actor === 'system' || source.startsWith('canonical-agent'))
    return deny(request, reply, 'agent_context')
  if (source.includes('tool_broker') || source.includes('tool-broker'))
    return deny(request, reply, 'tool_broker')
}

export async function settingsOutboundGateRoutes(
  fastify: FastifyInstance,
  options: { read?: typeof readOutboundGateSetting; write?: typeof writeOutboundGateSetting } = {}
): Promise<void> {
  const preHandler = [rejectNonHumanCaller, requireAuth, requireWorkspaceSettingsAdmin]
  fastify.get('/api/settings/outbound-gate', { preHandler }, async request =>
    (options.read ?? readOutboundGateSetting)(getDatabase(), request.tenantId!))
  fastify.put('/api/settings/outbound-gate', { preHandler }, async (request, reply) => {
    const parsed = modeSchema.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send({ error: 'Invalid outbound gate mode', code: 'VALIDATION_ERROR' })
    const result = await (options.write ?? writeOutboundGateSetting)(getDatabase(), {
      tenantId: request.tenantId!, userId: request.user!.id, mode: parsed.data.mode,
    })
    request.log.info({ event: 'outbound.gate.setting.changed', tenant_id: request.tenantId,
      at_vienna: new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna' }),
      user_id: request.user!.id, mode: parsed.data.mode }, 'Outbound mail gate setting changed')
    return result
  })
}
