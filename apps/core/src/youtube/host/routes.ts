import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth';
import { TenantAccessService } from '../../services/TenantAccessService';
import { TenantSettingMutationError } from '../../services/TenantSettingsService';
import { getDatabase } from '../../config/database';
import { YouTubeBrokerService } from './BrokerService';
import { getYouTubeRuntime } from './runtime';
import { YouTubeError, safeError } from '../errors';
import type { Scope, Settings } from '../contracts';
const idSchema = z.object({ id: z.string().uuid() }).strict();
const pageSchema = z.object({ offset: z.coerce.number().int().min(0).default(0), cursor: z.string().max(2048).optional() }).strict();
function scope(request: FastifyRequest): Scope {
    if (!request.tenantId || !request.user?.id)
        throw new YouTubeError('NOT_FOUND');
    return { tenantId: request.tenantId, userId: request.user.id, traceId: String(request.id) };
}
function key(request: FastifyRequest): string {
    const value = request.headers['idempotency-key'];
    if (typeof value !== 'string' || !value.trim() || value.length > 256)
        throw new YouTubeError('INVALID_INPUT', { field: 'Idempotency-Key' });
    return value;
}
/** A plugin-scoped handler does not change error behavior of unrelated API routes. */
function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof TenantSettingMutationError && error.code === 'STALE_SETTING_REVISION')
        return reply.code(409).send({ error: { code: 'SETTINGS_CONFLICT', message: 'Einstellungen neu laden.' } });
    if (error instanceof z.ZodError)
        return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: 'Ungültige Anfrage.', fields: error.issues.map(i => i.path.join('.')) } });
    const safe = safeError(error);
    const status = ['NOT_FOUND', 'SOURCE_NOT_ACCESSIBLE'].includes(safe.code) ? 404 : safe.code === 'DISABLED' ? 403 : safe.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400;
    return reply.code(status).send({ error: safe });
}
export async function youtubeRoutes(server: FastifyInstance): Promise<void> {
    const db = getDatabase(), service = new YouTubeBrokerService(db as any), runtime = getYouTubeRuntime(db as any);
    server.addHook('preHandler', requireAuth);
    server.setErrorHandler((error, _request, reply) => failure(reply, error));
    server.get('/api/youtube/settings', async (request) => {
        const actor = scope(request);
        await service.access(actor);
        const access = await new TenantAccessService().resolveTenantContextFresh({ userId: actor.userId, requestedTenantId: actor.tenantId });
        return { ...await runtime.settings.get(actor.tenantId), editable: access.isPlatformAdmin || access.tenantRole === 'admin',
            module_enabled: process.env.SARA_YOUTUBE_MODULE_ENABLED === 'true' };
    });
    server.patch('/api/youtube/settings', async (request) => {
        const actor = scope(request);
        const access = await new TenantAccessService().resolveTenantContextFresh({ userId: actor.userId, requestedTenantId: actor.tenantId });
        if (access.tenantId !== actor.tenantId || (!access.isPlatformAdmin && access.tenantRole !== 'admin'))
            throw new YouTubeError('NOT_FOUND');
        const body = z.object({ expected_revision: z.number().int().min(0), patch: z.record(z.string(), z.unknown()) }).strict().parse(request.body);
        return runtime.settings.update(actor.tenantId, actor.userId, body.expected_revision, body.patch as Partial<Settings>);
    });
    server.get('/api/youtube/runs', async (request) => {
        const actor = scope(request);
        await service.access(actor);
        const { offset } = pageSchema.parse(request.query);
        const rows = await runtime.repository.batches(actor, offset, 51), hasMore = rows.length > 50;
        return { runs: rows.slice(0, 50).map(b => ({ id: b.id, status: b.status, created_at: b.created_at, video_count: b.request_json.urls.length })), has_more: hasMore, next_offset: offset + Math.min(rows.length, 50) };
    });
    server.post('/api/youtube/runs', { bodyLimit: 1024 * 1024 }, async (request, reply) => {
        // API ingress cannot promote itself to Chat priority. Interactive UI is work; canonical
        // agents resolve task/chore/chat from trusted runtime and use the same BrokerService.
        const result = await service.start(scope(request), request.body, key(request), { ingress: 'work' });
        return reply.code(202).send(result);
    });
    server.get('/api/youtube/runs/:id', async (request) => service.status(scope(request), idSchema.parse(request.params).id, pageSchema.parse(request.query).offset));
    server.get('/api/youtube/runs/:id/result', async (request) => service.readResult(scope(request), idSchema.parse(request.params).id, pageSchema.parse(request.query).cursor));
    server.get('/api/youtube/sources/:id', async (request) => service.readSource(scope(request), idSchema.parse(request.params).id, pageSchema.parse(request.query).cursor));
    server.get('/api/youtube/runs/:id/download', async (request, reply) => {
        const actor = scope(request), id = idSchema.parse(request.params).id;
        const { format } = z.object({ format: z.enum(['md', 'json']) }).strict().parse(request.query);
        const report = await service.report(actor, id);
        return reply.header('Cache-Control', 'private, no-store').header('Content-Disposition', `attachment; filename="youtube-${id}.${format}"`)
            .type(format === 'md' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8')
            .send(format === 'md' ? report.markdown : JSON.stringify(report.analysis, null, 2));
    });
    server.get('/api/youtube/runs/:id/candidates', async (request) => {
        const actor = scope(request), id = idSchema.parse(request.params).id, { offset } = pageSchema.parse(request.query);
        const { analysis, batch } = await service.report(actor, id);
        const candidates = analysis.task_candidates.slice(offset, offset + 50).map((c, i) => ({ ...c, index: offset + i }));
        return { candidates, total: analysis.task_candidates.length, has_more: offset + candidates.length < analysis.task_candidates.length,
            next_offset: offset + candidates.length, final: batch.result_json !== null };
    });
    server.post('/api/youtube/runs/:id/tasks', async (request) => {
        const body = z.object({ indices: z.array(z.number().int().min(0)).min(1), target: z.object({ hat_id: z.string().uuid().optional(), initiative_id: z.string().uuid().optional() }).strict().default({}) }).strict().parse(request.body);
        return service.promoteTasks(scope(request), idSchema.parse(request.params).id, body.indices, body.target);
    });
    server.post('/api/youtube/runs/:id/cancel', async (request) => service.cancel(scope(request), idSchema.parse(request.params).id));
    server.post('/api/youtube/runs/:id/retry', async (request, reply) => reply.code(202).send(await service.retry(scope(request), idSchema.parse(request.params).id, key(request))));
}
