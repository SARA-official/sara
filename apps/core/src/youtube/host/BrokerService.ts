import type { Kysely } from 'kysely';
import { getDatabase } from '../../config/database';
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment';
import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService';
import { TenantAccessService } from '../../services/TenantAccessService';
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService';
import { ToolBrokerRunService } from '../../toolbroker/ToolBrokerRunService';
import { WorkPlannerService } from '../../workplanner/WorkPlannerService';
import { WorkPlannerQueueOutboxService } from '../../workplanner/WorkPlannerQueueOutboxService';
import { getWorkPlannerQueue } from '../../queues';
import { CAPABILITY, VERSION, type Scope, type Analysis, type Ingress } from '../contracts';
import { parseBatchRequest } from '../request';
import { sha256 } from '../captions';
import { YouTubeError } from '../errors';
import { emptyAnalysis, combineAnalyses } from '../analysis';
import { boundedTextPage, boundedSourcePage } from '../paging';
import { reportMarkdown, evidenceText } from '../report';
import { getYouTubeRuntime, youtubeCursorCodec } from './runtime';
import { buildYouTubePlan, compactSources } from './Workflow';
import { type BatchRow, type ItemRow } from './Repository';
export interface StartAuthority {
    sessionId?: string;
    runId?: string;
    brokerSessionId?: string;
    graphSnapshotId?: string;
    ingress: Ingress;
    retryOf?: string;
}
const refId = (ref: string, prefix: string) => {
    const id = ref.startsWith(prefix + ':') ? ref.slice(prefix.length + 1) : ref;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
        throw new YouTubeError('INVALID_INPUT');
    return id;
};
export class YouTubeBrokerService {
    constructor(readonly db: Kysely<any> = getDatabase() as Kysely<any>) { }
    private get runtime() { return getYouTubeRuntime(this.db); }
    async access(scope: Scope, write = false): Promise<void> {
        const access = await new TenantAccessService({ db: this.db }).resolveTenantContextFresh({ userId: scope.userId, requestedTenantId: scope.tenantId });
        if (access.tenantId !== scope.tenantId || (write && access.tenantRole === 'viewer'))
            throw new YouTubeError('NOT_FOUND');
    }
    async start(scope: Scope, raw: unknown, key: string, authority: StartAuthority) {
        await this.access(scope, true);
        if (process.env.SARA_YOUTUBE_MODULE_ENABLED !== 'true')
            throw new YouTubeError('DISABLED');
        await new ToolBrokerRolloutService(this.db).assertExecutionAllowed(scope.tenantId, CAPABILITY, VERSION);
        const settings = (await this.runtime.settings.get(scope.tenantId)).effective;
        if (!settings.enabled)
            throw new YouTubeError('DISABLED');
        const request = parseBatchRequest(raw, settings, authority.ingress);
        if (!key || key.length > 256)
            throw new YouTubeError('INVALID_INPUT');
        const batch = await this.runtime.repository.createBatch(scope, request, settings, key, authority.runId ?? null, authority.retryOf);
        const brokerRuns = new ToolBrokerRunService(this.db);
        const { run: broker } = await brokerRuns.createOrReplay({
            tenantId: scope.tenantId, requestedBy: scope.userId,
            agentSessionId: authority.sessionId ?? null, agentSessionRunId: authority.runId ?? null,
            toolBrokerSessionId: authority.brokerSessionId ?? null,
            capabilityGraphSnapshotId: authority.graphSnapshotId ?? null,
            idempotencyKey: `youtube:${batch.id}`, surface: authority.ingress === 'work' ? 'api' : authority.ingress,
            capabilityId: CAPABILITY, capabilityVersion: VERSION, adapterKey: 'sara.youtube.innertube', adapterVersion: VERSION,
            normalizedSchemaVersion: 'sara.youtube.final.v1', intent: { batch_id: batch.id, request_hash: batch.request_hash },
            initialStatus: 'planning', initialStatusMessage: 'YouTube-Quellen werden seriell importiert.',
        });
        if (broker.requested_by !== scope.userId || broker.intent_json?.batch_id !== batch.id)
            throw new YouTubeError('IDEMPOTENCY_CONFLICT');
        const planner = new WorkPlannerService(this.db);
        let plannerId = batch.workplanner_run_id;
        if (!plannerId) {
            const release = getRuntimeBuildMetadata().build_commit;
            if (!/^[a-f0-9]{40}$/.test(release))
                throw new YouTubeError('INVALID_INPUT', { field: 'runtime.build_commit' });
            const queue = getWorkPlannerQueue();
            const run = await planner.createRun({ tenantId: scope.tenantId, requestedBy: scope.userId,
                parentBrokerRunId: broker.id, idempotencyKey: `youtube:${batch.id}`, plan: buildYouTubePlan(batch.id),
                ingressEnvironment: getCapturedRuntimeEnvironment(), ingressReleaseSha: release,
                initialQueueIntent: { queueName: queue.name, userId: scope.userId, trigger: 'start' } });
            plannerId = run.id;
            await this.runtime.repository.bindPlanner(scope, batch.id, run.id);
        }
        if (!['complete', 'partial', 'failed', 'cancelled'].includes(batch.status)) {
            if (broker.status === 'planning')
                await brokerRuns.transition({ tenantId: scope.tenantId, runId: broker.id, from: ['planning'], to: 'executing', statusMessage: 'YouTube-Auftrag ist in der persistenten Worker-Queue.' });
            const outbox = new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db);
            const intent = await outbox.requestInitial({ tenantId: scope.tenantId, userId: scope.userId, runId: plannerId, trigger: 'start' });
            await outbox.activateIntent({ tenantId: scope.tenantId, intentId: intent.intent_id });
            // Durable intent already exists. An unavailable queue is recoverable by the shared outbox.
            await outbox.deliverIntent({ tenantId: scope.tenantId, intentId: intent.intent_id });
        }
        const terminal = ['complete', 'partial', 'failed', 'cancelled'].includes(batch.status);
        return { schema: 'sara.youtube.execution.v1', batch_id: batch.id, broker_run_id: broker.id,
            workplanner_run_id: plannerId, trace_id: broker.trace_id, status: terminal ? batch.status : 'queued',
            result_ref: `youtube_batch:${batch.id}`, url: `/tools/youtube?run=${batch.id}`,
            ...(terminal ? {} : { background_handoff: { schema: 'sara.toolbroker.background-handoff.v1', broker_run_id: broker.id, workplanner_run_id: plannerId, state: 'queued' } }) };
    }
    async status(scope: Scope, id: string, offset = 0) {
        await this.access(scope);
        const batch = await this.runtime.repository.batch(scope, refId(id, 'youtube_batch'));
        const items = await this.runtime.repository.items(scope, batch.id, offset, 50);
        let plannerStatus: string | null = null;
        let resumeAt: string | null = null;
        if (batch.workplanner_run_id) {
            const access = await new WorkPlannerService(this.db).getAccessRecord(scope.tenantId, batch.workplanner_run_id);
            if (!access || access.requested_by !== scope.userId)
                throw new YouTubeError('NOT_FOUND');
            plannerStatus = (await new WorkPlannerService(this.db).getStatus(scope.tenantId, batch.workplanner_run_id)).status;
            if (plannerStatus === 'waiting_for_background') {
                const wait = await this.db.selectFrom('workplanner_node')
                    .select('run_after')
                    .where('tenant_id', '=', scope.tenantId)
                    .where('run_id', '=', batch.workplanner_run_id)
                    .where('node_key', '=', 'youtube_import')
                    .where('status', '=', 'waiting_for_background')
                    .orderBy('run_after', 'asc')
                    .executeTakeFirst();
                if (wait?.run_after instanceof Date && Number.isFinite(wait.run_after.getTime()))
                    resumeAt = wait.run_after.toISOString();
                else if (typeof wait?.run_after === 'string' && Number.isFinite(Date.parse(wait.run_after)))
                    resumeAt = new Date(wait.run_after).toISOString();
            }
        }
        const status = plannerStatus === 'cancelled' ? 'cancelled' : plannerStatus === 'failed' || plannerStatus === 'timed_out' ? 'failed' : batch.status;
        const all = await this.runtime.repository.allItems(scope, batch.id);
        return { schema: 'sara.youtube.status.v1', id: batch.id, status, planner_status: plannerStatus, resume_at: resumeAt,
            workplanner_run_id: batch.workplanner_run_id, requested_count: batch.request_json.urls.length,
            imported_count: all.filter(i => i.source_revision_id).length, failed_count: all.filter(i => i.status === 'failed').length,
            items: items.map(i => ({ index: i.item_index, video_id: i.video_id, status: i.status, source_ref: i.source_revision_id ? `youtube_source:${i.source_revision_id}` : null, error: i.error_json, cache_hit: i.cache_hit })),
            offset, has_more: offset + items.length < batch.request_json.urls.length, next_offset: offset + items.length,
            artifacts: batch.artifact_receipts, created_at: batch.created_at, updated_at: batch.updated_at };
    }
    async report(scope: Scope, id: string): Promise<{
        batch: BatchRow;
        analysis: Analysis;
        markdown: string;
        items: ItemRow[];
    }> {
        await this.access(scope);
        const batch = await this.runtime.repository.batch(scope, refId(id, 'youtube_batch'));
        const items = await this.runtime.repository.allItems(scope, batch.id);
        // A deleted/revoked source must not leave its derived private report readable via this route.
        if (items.some(i => (i.status === 'imported' || i.status === 'partial') && !i.source_revision_id))
            throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
        const ids = items.flatMap(i => i.source_revision_id ? [i.source_revision_id] : []);
        let analysis = batch.result_json;
        if (!analysis) {
            const maps = (await this.runtime.repository.pieces(scope, batch.id, 'map')).filter(p => p.piece_key.startsWith('map:'));
            const sources = await compactSources(this.runtime.repository, scope, ids, maps.map(p => p.result_json));
            analysis = maps.length ? combineAnalyses(maps.map(p => p.result_json), sources, []) : emptyAnalysis([]);
            analysis.coverage.complete = false;
            analysis.limitations.push('Zwischenstand. Nicht alle angeforderten Quellen und Verarbeitungsschritte sind abgeschlossen.');
        }
        const sources = await compactSources(this.runtime.repository, scope, ids, [analysis]);
        // Workflow stores only safeError's code/message here. Keep every item's acquisition
        // outcome in the paginated report: an unavailable source has no SourceRevision to render.
        const sourceStatus = ['## Quellenstatus', '', ...items.map(item => JSON.stringify({
            index: item.item_index, video_id: item.video_id, status: item.status,
            source_ref: item.source_revision_id ? `youtube_source:${item.source_revision_id}` : null,
            error: item.error_json,
            ...(item.status === 'failed' && !item.error_json ? { limitation: 'Fehlergrund nicht verfügbar.' } : {}),
        }))].join('\n');
        return { batch, analysis, items, markdown: reportMarkdown(analysis, sources) + '\n' + sourceStatus + '\n' };
    }
    async readResult(scope: Scope, ref: string, cursor?: string) {
        const { batch, analysis, markdown, items } = await this.report(scope, ref);
        const codec = youtubeCursorCodec(), binding = codec.binding(scope, 'result', batch.id, sha256(markdown));
        const settings = (await this.runtime.settings.get(scope.tenantId)).effective;
        const page = boundedTextPage(markdown, codec.decode(cursor, binding), settings.analysis_page_chars);
        return { schema: 'sara.youtube.result-page.v1', result_ref: `youtube_batch:${batch.id}`,
            ...page, source_coverage_complete: analysis.coverage.complete, status: batch.status,
            requested_count: items.length, imported_count: items.filter(item => item.source_revision_id).length,
            failed_count: items.filter(item => item.status === 'failed').length,
            response_complete: page.from_char === 0 && !page.has_more,
            read_instruction: 'response_complete describes report transport only; status and source_coverage_complete describe the source outcome. Follow every read_cursor to read all item errors in Quellenstatus. Report the actual safe error code/reason and coverage gaps. SOURCE_BLOCKED means access was blocked; caption availability is unknown. Only NO_CAPTIONS establishes no caption tracks on an accessible video. Do not infer video contents from a failed acquisition.',
            read_cursor: page.has_more ? codec.encode(binding, page.to_char) : null };
    }
    async readSource(scope: Scope, ref: string, cursor?: string) {
        await this.access(scope);
        const source = await this.runtime.repository.getSource(scope, refId(ref, 'youtube_source'));
        const codec = youtubeCursorCodec(), binding = codec.binding(scope, 'source', source.id, source.content_sha256);
        const settings = (await this.runtime.settings.get(scope.tenantId)).effective;
        const page = boundedSourcePage(source, codec.decode(cursor, binding), settings.analysis_page_chars);
        return { ...page, read_cursor: page.has_more ? codec.encode(binding, page.to_char) : null };
    }
    async cancel(scope: Scope, id: string) {
        await this.access(scope, true);
        const batch = await this.runtime.repository.batch(scope, refId(id, 'youtube_batch'));
        if (batch.workplanner_run_id)
            await new WorkPlannerService(this.db).requestCancellation(scope.tenantId, batch.workplanner_run_id);
        await this.runtime.repository.patchBatch(scope, batch.id, { status: 'cancelled' });
        for (const item of await this.runtime.repository.allItems(scope, batch.id))
            if (item.status === 'pending')
                await this.runtime.serializer.cancelPending(`yt.${batch.id}.${item.item_index}`);
        return { status: 'cancelled', id: batch.id };
    }
    async promoteTasks(scope: Scope, id: string, indices: number[], target: {
        hat_id?: string;
        initiative_id?: string;
    }) {
        await this.access(scope, true);
        const { batch, analysis } = await this.report(scope, id);
        if (!Array.isArray(indices) || !indices.length || indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= analysis.task_candidates.length))
            throw new YouTubeError('INVALID_INPUT');
        if (!batch.result_json)
            throw new YouTubeError('INVALID_INPUT', { reason: 'Wait for the final candidate revision.' });
        const items = await this.runtime.repository.allItems(scope, batch.id);
        const sources = await compactSources(this.runtime.repository, scope, items.flatMap(i => i.source_revision_id ? [i.source_revision_id] : []), [analysis]);
        const { coreEngine } = await import('../../coreengine/coreEngine');
        const outcomes = [];
        for (const index of [...new Set(indices)]) {
            const candidate = analysis.task_candidates[index]!;
            const description = [candidate.description, candidate.definition_of_done ? `Definition of Done: ${candidate.definition_of_done}` : '', evidenceText(candidate.evidence, sources), `YouTube-Analyse ${batch.id}; Kandidat ${index}`].filter(Boolean).join('\n\n');
            outcomes.push({ index, result: await coreEngine.execute({ source: 'ui', lane: 'execution', tenant_id: scope.tenantId,
                    principal_type: 'human', principal_id: scope.userId, active_hat_id: target.hat_id ?? null,
                    idempotency_key: `youtube:${batch.id}:task:${index}`,
                    raw_intent: { intent: 'tasks.create', payload: { title: candidate.title, description, status: 'backlog', ...target } } }, { authenticatedTenantId: scope.tenantId, authenticatedUserId: scope.userId, traceId: scope.traceId }) });
        }
        return { outcomes };
    }
    async retry(scope: Scope, id: string, key: string) {
        const { batch } = await this.report(scope, id);
        // New immutable attempt; cached completed sources and AudioService chunk cache are reused.
        return this.start(scope, { ...batch.request_json, refresh: false }, key, { ingress: batch.request_json.ingress, retryOf: batch.id });
    }
}
