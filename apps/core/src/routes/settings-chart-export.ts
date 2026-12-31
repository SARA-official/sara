/** Layered chart export defaults; server-authenticated scope is the only authority. */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { requireWorkspaceSettingsAdmin } from '../middleware/settingsCapabilities'
import { chartExportPatchSchema } from '../artifacts/chart/exportOptions'
import { readChartExportSettings, updateChartExportSettings } from '../artifacts/chart/settings'
export async function settingsChartExportRoutes(server: FastifyInstance): Promise<void> {
  server.get('/api/settings/chart-export', { preHandler: [requireAuth] }, async (request, reply) => {
    if (!request.tenantId || !request.user?.id) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    reply.header('Cache-Control', 'no-store')
    return reply.send(await readChartExportSettings(request.tenantId, request.user.id))
  })
  server.put('/api/settings/chart-export', { preHandler: [requireAuth, async (request, reply) => {
    if ((request.query as { scope?: unknown })?.scope === 'workspace') await requireWorkspaceSettingsAdmin(request, reply)
  }] }, async (request, reply) => {
    if (!request.tenantId || !request.user?.id) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const query = z.object({ scope: z.enum(['workspace', 'user']) }).strict().safeParse(request.query)
    const patch = chartExportPatchSchema.nullable().safeParse(request.body)
    if (!query.success || !patch.success) return reply.code(400).send({ error: 'Invalid chart export defaults or scope.', code: 'VALIDATION_ERROR' })
    reply.header('Cache-Control', 'no-store')
    try { return reply.send(await updateChartExportSettings({ tenantId: request.tenantId, userId: request.user.id, scope: query.data.scope, patch: patch.data, requestId: request.id })) }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'STALE_SETTING_REVISION') return reply.code(409).send({ error: 'Chart export defaults changed; reload and retry.', code: 'STALE_SETTING_REVISION' })
      throw error
    }
  })
}
