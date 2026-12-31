/** Authorized ephemeral chart downloads; no output slot, asset or revision is written. */
import type { FastifyInstance } from 'fastify'
import { requireAuth } from '../middleware/auth'
import { getDatabase } from '../config/database'
import { canonicalArtifactService } from '../artifacts/service'
import { ArtifactError } from '../artifacts/types'
import { chartExportPatchSchema, mergeChartExportOptions } from '../artifacts/chart/exportOptions'
import { readChartExportSettings } from '../artifacts/chart/settings'
import { renderChartDownload } from '../artifacts/chart/export'
export async function chartExportRoutes(server: FastifyInstance): Promise<void> {
  server.post<{ Params: { artifactId: string } }>('/api/artifacts/:artifactId/chart-export', { preHandler: [requireAuth] }, async (request, reply) => {
    if (!request.tenantId || !request.user?.id) return reply.code(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    const override = chartExportPatchSchema.safeParse(request.body ?? {})
    if (!override.success) return reply.code(400).send({ error: 'Invalid chart export options.', code: 'VALIDATION_ERROR', details: override.error.flatten() })
    reply.header('Cache-Control', 'no-store')
    try {
      // Exactly the canonical artifact read seam: verified tenant AND authenticated owner.
      const artifact = await canonicalArtifactService.resolve(request.params.artifactId, { tenant_id: request.tenantId, owner_user_id: request.user.id, agent_id: null })
      if (artifact.artifact_type !== 'chart') return reply.code(400).send({ error: 'This artifact is not a chart.', code: 'OUTPUT_UNSUPPORTED' })
      const [settings, preference] = await Promise.all([
        readChartExportSettings(request.tenantId, request.user.id),
        getDatabase().selectFrom('user_preferences').select('ui_locale').where('user_id', '=', request.user.id).executeTakeFirst(),
      ])
      const options = mergeChartExportOptions(settings.effective, override.data)
      const file = await renderChartDownload({ source: artifact.current_revision.source_json, title: artifact.title, tenantId: request.tenantId, userId: request.user.id, revisionId: artifact.current_revision.id, locale: preference?.ui_locale ?? 'de-AT', options })
      return reply.header('Content-Type', file.mime).header('Content-Disposition', `attachment; filename="chart.${options.format}"`).header('X-Content-Type-Options', 'nosniff').send(file.bytes)
    } catch (error) {
      if (error instanceof ArtifactError) return reply.code(error.code === 'REFERENCE_NOT_ACCESSIBLE' ? 404 : error.code === 'OWNER_CONTEXT_REQUIRED' ? 403 : error.code === 'PAYLOAD_LIMIT' ? 413 : 400).send({ error: { code: error.code, message: error.message, retryable: false } })
      throw error
    }
  })
}
