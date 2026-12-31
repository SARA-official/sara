import type { WorkPlannerNodeExecutionContext } from '../../workplanner/EmailRetrievalWorkPlannerNodeExecutor';
import type { WorkPlannerNodeExecutionResult, WorkPlannerPlan } from '../../workplanner/types';
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext';
import { TenantAccessService } from '../../services/TenantAccessService';
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService';
import { CAPABILITY, VERSION, type Scope, type Analysis, type SourceRevision, type EvidenceRef, type ModelPort } from '../contracts';
import { YouTubeError, safeError, assertActive } from '../errors';
import { analyzeChunk, buildChunks, combineAnalyses, emptyAnalysis, coverageComplete } from '../analysis';
import { synthesisGroups, synthesize, synthesisPacket } from '../synthesis';
import { sha256 } from '../captions';
import { documentVolumes, reportMarkdown } from '../report';
import type { YouTubeIngestService } from '../ingest';
import { YouTubeRepository, youtubeJson, type BatchRow, type NodeFence, type PieceRow } from './Repository';
import type { YouTubeSettingsService } from './SettingsService';
export function buildYouTubePlan(batchId: string): WorkPlannerPlan {
    return { version: 'sara.workplanner.plan.v2', capability_id: CAPABILITY, capability_version: VERSION,
        budget_profile: 'background_exhaustive', operation_deadline_at: null,
        metadata: { youtube_batch_id: batchId, request_scope: 'explicit_video_ids' },
        nodes: [
            { node_key: 'youtube_import', node_type: 'provider_live_read', input: { operation: 'youtube.import', batch_id: batchId },
                required: true, parallelizable: true, timeout_ms: 3600000, max_attempts: 1, execution_pool: 'coordinator' },
            { node_key: 'youtube_analysis', node_type: 'answer_synthesis', input: { operation: 'youtube.analyze', batch_id: batchId },
                required: true, parallelizable: true, timeout_ms: 3600000, max_attempts: 1, execution_pool: 'coordinator' },
            { node_key: 'final_pack', node_type: 'final_pack', depends_on: ['youtube_import', 'youtube_analysis'],
                input: { operation: 'youtube.publish', batch_id: batchId }, required: true, timeout_ms: 3600000, max_attempts: 1, execution_pool: 'coordinator' },
        ] };
}
function checkpoint(context: WorkPlannerNodeExecutionContext, batch: BatchRow, phase: string, at = Date.now() + 250): WorkPlannerNodeExecutionResult {
    return { status: 'waiting_for_background', continuation: { version: 'sara.workplanner.continuation.v1',
            token: sha256(`${batch.id}:${phase}:${at}`), resume_at: new Date(at).toISOString(), safe_state: { batch_id: batch.id, phase } },
        output: { schema: 'sara.youtube.progress.v1', batch_ref: `youtube_batch:${batch.id}`, status: phase } };
}
function fence(context: WorkPlannerNodeExecutionContext): NodeFence {
    if (!context.leaseOwner || context.leaseGeneration === undefined)
        throw new YouTubeError('CANCELLED');
    return { runId: context.runId, nodeId: context.nodeId, leaseOwner: context.leaseOwner, leaseGeneration: context.leaseGeneration };
}
export function collectEvidence(analyses: Analysis[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    const add = (refs: EvidenceRef[]) => { for (const ref of refs) {
        const set = result.get(ref.source_revision_id) ?? new Set<string>();
        ref.segment_ids.forEach(s => set.add(s));
        result.set(ref.source_revision_id, set);
    } };
    for (const a of analyses) {
        for (const family of [a.details, a.list, a.checklist, a.task_candidates, a.findings, a.comparison])
            for (const item of family)
                add(item.evidence);
    }
    return result;
}
export async function compactSources(repo: YouTubeRepository, scope: Scope, ids: string[], analyses: Analysis[]): Promise<SourceRevision[]> {
    const evidence = collectEvidence(analyses);
    const sources: SourceRevision[] = [];
    // Only exact cited cues are loaded for synthesis/rendering, not every full video transcript.
    for (const id of ids)
        sources.push(await repo.sourceWithEvidence(scope, id, [...(evidence.get(id) ?? [])]));
    return sources;
}
export class YouTubeWorkflow {
    constructor(private readonly repo: YouTubeRepository, private readonly ingest: YouTubeIngestService, private readonly settings: YouTubeSettingsService, private readonly model: ModelPort) { }
    async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
        const batchId = context.input.batch_id;
        if (!context.requestedBy || typeof batchId !== 'string')
            throw new YouTubeError('INVALID_INPUT');
        const scope: Scope = { tenantId: context.tenantId, userId: context.requestedBy, traceId: context.runId };
        return runWithDatabaseTenantContext({ tenantId: scope.tenantId, userId: scope.userId }, async () => {
            assertActive(context.signal);
            if (process.env.SARA_YOUTUBE_MODULE_ENABLED !== 'true')
                throw new YouTubeError('DISABLED');
            if (await context.isCancellationRequested())
                throw new YouTubeError('CANCELLED');
            const access = await new TenantAccessService({ db: this.repo.db }).resolveTenantContextFresh({ userId: scope.userId, requestedTenantId: scope.tenantId });
            if (access.tenantId !== scope.tenantId || access.tenantRole === 'viewer')
                throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
            await new ToolBrokerRolloutService(this.repo.db).assertExecutionAllowed(scope.tenantId, CAPABILITY, VERSION);
            if (!(await this.settings.get(scope.tenantId)).effective.enabled)
                throw new YouTubeError('DISABLED');
            const batch = await this.repo.batch(scope, batchId);
            await this.repo.bindPlanner(scope, batch.id, context.runId);
            if (batch.status === 'cancelled')
                throw new YouTubeError('CANCELLED');
            if (context.input.operation === 'youtube.import')
                return this.importNext(context, scope, batch);
            if (context.input.operation === 'youtube.analyze')
                return this.analyzeNext(context, scope, batch);
            if (context.input.operation === 'youtube.publish')
                return this.publish(context, scope, batch);
            throw new YouTubeError('INVALID_INPUT');
        });
    }
    private async importNext(c: WorkPlannerNodeExecutionContext, scope: Scope, batch: BatchRow): Promise<WorkPlannerNodeExecutionResult> {
        const item = await this.repo.nextItem(scope, batch.id);
        if (!item)
            return { status: 'completed', output: { schema: 'sara.youtube.import-complete.v1', batch_ref: `youtube_batch:${batch.id}` } };
        await this.repo.patchBatch(scope, batch.id, { status: 'importing' }, fence(c));
        try {
            let source: SourceRevision | null = null;
            let cacheHit = false;
            if (item.audio_receipt_json) {
                source = await this.ingest.transcribe({ scope, videoId: item.video_id, audio: item.audio_receipt_json, preferences: batch.request_json.language_preferences, signal: c.signal });
            }
            else {
                // Settings affecting access/egress are live; semantic language/output selections are pinned.
                const liveSettings = (await this.settings.get(scope.tenantId)).effective;
                const result = await this.ingest.import({ scope, videoId: item.video_id, requestId: `yt.${batch.id}.${item.item_index}`,
                    ingress: batch.request_json.ingress, settings: liveSettings, preferences: batch.request_json.language_preferences,
                    refresh: batch.request_json.refresh, signal: c.signal,
                    saveAudioReceipt: async (audio) => this.repo.updateItem(scope, batch.id, item.item_index, { audio_receipt_json: youtubeJson(audio) }, fence(c)) });
                if (result.status === 'waiting')
                    return checkpoint(c, batch, `waiting_${result.reason}`, Date.parse(result.resume_at));
                if (result.status === 'audio_downloaded')
                    return checkpoint(c, batch, 'audio_ready');
                source = result.source;
                cacheHit = result.cache_hit;
            }
            assertActive(c.signal);
            if (await c.isCancellationRequested())
                throw new YouTubeError('CANCELLED');
            await this.ingest.forgetPending(`yt.${batch.id}.${item.item_index}`);
            await this.repo.updateItem(scope, batch.id, item.item_index, { status: source.acquisition_complete ? 'imported' : 'partial', source_revision_id: source.id, cache_hit: cacheHit }, fence(c));
            await c.checkpointProgress?.({ checkpoint: { item_index: item.item_index, source_ref: `youtube_source:${source.id}` }, progressFingerprint: source.content_sha256, disposition: 'progressed' });
        }
        catch (error) {
            if (c.signal.aborted || await c.isCancellationRequested() || (error instanceof YouTubeError && error.code === 'CANCELLED'))
                throw error;
            await this.repo.updateItem(scope, batch.id, item.item_index, { status: 'failed', error_json: youtubeJson(safeError(error)) }, fence(c));
        }
        return checkpoint(c, batch, 'importing');
    }
    private async analyzeNext(c: WorkPlannerNodeExecutionContext, scope: Scope, batch: BatchRow): Promise<WorkPlannerNodeExecutionResult> {
        const items = await this.repo.allItems(scope, batch.id);
        if (!batch.request_json.outputs.length) {
            if (items.some(i => i.status === 'pending'))
                return checkpoint(c, batch, 'waiting_import', Date.now() + 5000);
            return { status: 'completed', output: { schema: 'sara.youtube.analysis-not-requested.v1', batch_ref: `youtube_batch:${batch.id}` } };
        }
        for (const item of items) {
            if (!item.source_revision_id)
                continue;
            if (await this.repo.piece(scope, batch.id, `done:${item.source_revision_id}`))
                continue;
            const source = await this.repo.getSource(scope, item.source_revision_id);
            const chunks = buildChunks([source], batch.settings_json.analysis_chunk_chars);
            for (const chunk of chunks) {
                const key = `map:${source.id}:${chunk.id}`;
                if (await this.repo.piece(scope, batch.id, key))
                    continue;
                const generated = await analyzeChunk({ model: this.model, scope, chunk, sources: [source],
                    question: batch.request_json.question, outputs: batch.request_json.outputs, signal: c.signal, runId: batch.id });
                generated.analysis.coverage = { source_revision_ids: [source.id], processed_segment_ids: chunk.pieces.map(p => `${source.id}:${p.segment_id}`), complete: false };
                await this.repo.savePiece(scope, batch.id, { piece_key: key, piece_kind: 'map', input_hash: chunk.id, result_json: generated.analysis, usage_json: generated.usage }, fence(c));
                await c.checkpointProgress?.({ checkpoint: { piece_key: key }, progressFingerprint: chunk.id, disposition: 'progressed' });
                return checkpoint(c, batch, 'analyzing');
            }
            const done = emptyAnalysis([source]);
            done.coverage.complete = coverageComplete([source], chunks);
            await this.repo.savePiece(scope, batch.id, { piece_key: `done:${source.id}`, piece_kind: 'map', input_hash: source.content_sha256, result_json: done, usage_json: {} }, fence(c));
            return checkpoint(c, batch, 'source_analyzed');
        }
        if (items.some(i => i.status === 'pending'))
            return checkpoint(c, batch, 'waiting_import', Date.now() + 5000);
        const rows = await this.repo.pieces(scope, batch.id, 'map');
        const maps = rows.filter(r => r.piece_key.startsWith('map:'));
        const ids = items.flatMap(i => i.source_revision_id ? [i.source_revision_id] : []);
        if (!maps.length) {
            const empty = emptyAnalysis([]);
            empty.limitations = ['Keine auswertbare Transkriptquelle verfügbar.'];
            await this.repo.patchBatch(scope, batch.id, { result_json: youtubeJson(empty) }, fence(c));
            return { status: 'completed', output: { schema: 'sara.youtube.analysis-failed.v1', result_ref: `youtube_batch:${batch.id}`, status: 'failed' } };
        }
        let level = 0;
        let parts = maps.map(p => p.result_json);
        const sources = await compactSources(this.repo, scope, ids, parts);
        // Hierarchical synthesis only changes the summary/comparison, never deletes map details.
        while (parts.length > 1) {
            const groups = synthesisGroups(parts, Math.max(80000, batch.settings_json.analysis_chunk_chars * 3));
            const next: Analysis[] = [];
            for (let group = 0; group < groups.length; group++) {
                if (groups[group]!.length === 1) {
                    next.push(groups[group]![0]!);
                    continue;
                }
                const key = `reduce:${level}:${String(group).padStart(8, '0')}`;
                const inputHash = sha256(JSON.stringify(groups[group]!.map(synthesisPacket)));
                const existing = await this.repo.piece(scope, batch.id, key);
                if (existing) {
                    if (existing.input_hash !== inputHash)
                        throw new YouTubeError('IDEMPOTENCY_CONFLICT');
                    next.push(existing.result_json);
                    continue;
                }
                const generated = await synthesize({ model: this.model, scope, parts: groups[group]!, sources, question: batch.request_json.question, signal: c.signal, logicalId: `youtube:${batch.id}:${key}` });
                await this.repo.savePiece(scope, batch.id, { piece_key: key, piece_kind: 'reduce', input_hash: inputHash, result_json: generated.analysis, usage_json: generated.usage }, fence(c));
                return checkpoint(c, batch, 'synthesizing');
            }
            parts = next;
            level++;
        }
        const result = combineAnalyses(maps.map(p => p.result_json), sources, []);
        result.summary = parts[0]!.summary;
        result.comparison = [...result.comparison, ...parts[0]!.comparison];
        const completed = rows.filter(r => r.piece_key.startsWith('done:'));
        result.coverage = { source_revision_ids: ids,
            processed_segment_ids: [...new Set(maps.flatMap(p => p.result_json.coverage.processed_segment_ids))],
            complete: items.length === ids.length && completed.length === ids.length && completed.every(p => p.result_json.coverage.complete) };
        const failed = items.filter(i => i.status === 'failed');
        if (failed.length)
            result.limitations.push(`${failed.length} von ${items.length} Videos konnten nicht importiert werden. Fehler und Video-IDs stehen im Quellenstatus.`);
        await this.repo.patchBatch(scope, batch.id, { status: 'publishing', result_json: youtubeJson(result) }, fence(c));
        return { status: 'completed', output: { schema: 'sara.youtube.analysis-complete.v1', result_ref: `youtube_batch:${batch.id}` } };
    }
    private async publish(c: WorkPlannerNodeExecutionContext, scope: Scope, batch: BatchRow): Promise<WorkPlannerNodeExecutionResult> {
        const current = await this.repo.batch(scope, batch.id);
        const items = await this.repo.allItems(scope, batch.id);
        const ids = items.flatMap(i => i.source_revision_id ? [i.source_revision_id] : []);
        const result = current.result_json ?? emptyAnalysis([]);
        if (!batch.request_json.outputs.length) {
            result.coverage = { source_revision_ids: ids, processed_segment_ids: [], complete: items.length === ids.length && items.every(i => i.status === 'imported') };
            result.limitations = ['Nur Import angefordert; keine KI-Analyse ausgeführt.'];
        }
        const sources = await compactSources(this.repo, scope, ids, [result]);
        const receipts = [...current.artifact_receipts];
        if (batch.request_json.create_document && result.summary) {
            const { CanonicalArtifactService } = await import('../../artifacts/service');
            const service = new CanonicalArtifactService(this.repo.db);
            const volumes = documentVolumes(reportMarkdown(result, sources));
            for (let i = receipts.length; i < volumes.length; i++) {
                assertActive(c.signal);
                if (await c.isCancellationRequested())
                    throw new YouTubeError('CANCELLED');
                // CanonicalArtifactService is the sole writer and owns owner checks and render outbox.
                const receipt = await service.createWithFirstRevision({ type: 'document', title: volumes[i]!.title,
                    source: volumes[i], source_kind: 'agent_created', source_schema_version: 1, outputs: batch.request_json.document_formats,
                    idempotency_key: `youtube:${batch.id}:document:${i}`, locale: 'de' }, { tenant_id: scope.tenantId, owner_user_id: scope.userId });
                receipts.push(receipt as unknown as Record<string, unknown>);
                await this.repo.patchBatch(scope, batch.id, { artifact_receipts: youtubeJson(receipts) }, fence(c));
            }
        }
        const status = ids.length === 0 ? 'failed' : result.coverage.complete ? 'complete' : 'partial';
        await this.repo.patchBatch(scope, batch.id, { status, result_json: youtubeJson(result) }, fence(c));
        // Deliberately small pointer. The ordinary WorkPlanner handoff resumes Chat; result reads
        // re-authorize all source revisions and paginate the full owner-private report.
        return { status: 'completed', output: { schema: 'sara.youtube.final.v1', status,
                result_ref: `youtube_batch:${batch.id}`, source_count: ids.length, requested_count: items.length,
                artifacts_ref: `youtube_batch:${batch.id}`,
                read_instruction: 'Use connected_system_read capability sara.youtube.transcript, mode result, record_ref=result_ref. Follow every cursor or disclose partial coverage.' } };
    }
}
