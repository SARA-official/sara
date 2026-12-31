import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { getDatabase } from '../../config/database';
import type { Acquisition, Analysis, BatchRequest, Repository, SavedAsset, Scope, Settings, SourceRevision } from '../contracts';
import { sha256 } from '../captions';
import { YouTubeError, type safeError } from '../errors';
import type { DownloadedAudio } from '../ingest';
export interface BatchRow {
    id: string;
    tenant_id: string;
    owner_user_id: string;
    request_hash: string;
    request_json: BatchRequest;
    settings_json: Settings;
    workplanner_run_id: string | null;
    agent_session_run_id: string | null;
    status: string;
    result_json: Analysis | null;
    artifact_receipts: Array<Record<string, unknown>>;
    created_at: Date;
    updated_at: Date;
}
export interface ItemRow {
    item_index: number;
    video_id: string;
    status: string;
    source_revision_id: string | null;
    audio_receipt_json: DownloadedAudio | null;
    error_json: ReturnType<typeof safeError> | null;
    cache_hit: boolean;
}
export interface PieceRow {
    piece_key: string;
    piece_kind: 'map' | 'reduce';
    input_hash: string;
    result_json: Analysis;
    usage_json: Record<string, unknown>;
}
export interface NodeFence {
    runId: string;
    nodeId: string;
    leaseOwner: string;
    leaseGeneration: string | number | bigint;
}
const j = (v: unknown) => sql `${JSON.stringify(v)}::jsonb`;
export class YouTubeRepository implements Repository {
    constructor(readonly db: Kysely<any> = getDatabase() as Kysely<any>) { }
    private owner(query: any, scope: Scope) { return query.where('tenant_id', '=', scope.tenantId).where('owner_user_id', '=', scope.userId); }
    async findSource(scope: Scope, videoId: string, preferences: string[], maxAgeSeconds: number | null): Promise<SourceRevision | null> {
        let query = this.owner(this.db.selectFrom('youtube_source_revision').selectAll(), scope)
            .where('video_id', '=', videoId).where('preferences_hash', '=', sha256(JSON.stringify(preferences)));
        if (maxAgeSeconds !== null)
            query = query.where('created_at', '>=', new Date(Date.now() - maxAgeSeconds * 1000));
        // Do not revive an old revision if the newest is revoked. A deliberate refresh is required.
        const row = await query.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
        if (!row)
            return null;
        await this.authorizeAssets(scope, row);
        return this.source(row);
    }
    async getSource(scope: Scope, id: string): Promise<SourceRevision> {
        const row = await this.owner(this.db.selectFrom('youtube_source_revision').selectAll(), scope).where('id', '=', id).executeTakeFirst();
        if (!row)
            throw new YouTubeError('NOT_FOUND');
        await this.authorizeAssets(scope, row);
        return this.source(row);
    }
    private source(row: any): SourceRevision {
        return { ...row.source_json, id: row.id, tenant_id: row.tenant_id, owner_user_id: row.owner_user_id,
            text_asset_id: row.text_asset_id, text_asset_version_id: row.text_asset_version_id,
            original_asset_id: row.original_asset_id, original_asset_version_id: row.original_asset_version_id,
            created_at: new Date(row.created_at).toISOString() };
    }
    private async authorizeAssets(scope: Scope, row: any): Promise<void> {
        const ids = [...new Set([row.text_asset_id, row.original_asset_id])];
        const assets = await this.db.selectFrom('assets').select(['id', 'owner_id', 'no_ai_usage', 'deleted_at'])
            .where('tenant_id', '=', scope.tenantId).where('owner_id', '=', scope.userId).where('id', 'in', ids).execute();
        if (assets.length !== ids.length || assets.some(a => a.deleted_at || a.no_ai_usage || a.owner_id !== scope.userId))
            throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
        const versions = await this.db.selectFrom('asset_versions').select(['id', 'asset_id', 'status', 'deleted_at'])
            .where('asset_id', 'in', ids).where('id', 'in', [row.text_asset_version_id, row.original_asset_version_id]).execute();
        for (const [id, asset] of [[row.text_asset_version_id, row.text_asset_id], [row.original_asset_version_id, row.original_asset_id]]) {
            if (!versions.some(v => v.id === id && v.asset_id === asset && !v.deleted_at && v.status === 'ready'))
                throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
        }
    }
    async sourceMetadata(scope: Scope, id: string): Promise<SourceRevision> {
        const row = await this.owner(this.db.selectFrom('youtube_source_revision').select([
            'id', 'tenant_id', 'owner_user_id', 'text_asset_id', 'text_asset_version_id', 'original_asset_id', 'original_asset_version_id', 'created_at',
            sql `source_json - 'segments'`.as('source_json'),
        ]), scope).where('id', '=', id).executeTakeFirst();
        if (!row)
            throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
        await this.authorizeAssets(scope, row);
        return { ...this.source(row), segments: [] };
    }
    async sourceWithEvidence(scope: Scope, id: string, segmentIds: string[]): Promise<SourceRevision> {
        const header = await this.sourceMetadata(scope, id);
        if (!segmentIds.length)
            return header;
        const row = await this.owner(this.db.selectFrom('youtube_source_revision').select([
            sql `(SELECT COALESCE(jsonb_agg(cue), '[]'::jsonb)
        FROM jsonb_array_elements(source_json->'segments') cue
        WHERE cue->>'id' = ANY(${segmentIds}::text[]))`.as('segments'),
        ]), scope).where('id', '=', id).executeTakeFirstOrThrow();
        if (row.segments.length !== new Set(segmentIds).size)
            throw new YouTubeError('EVIDENCE_INVALID');
        return { ...header, segments: row.segments };
    }
    async pieces(scope: Scope, id: string, kind: 'map' | 'reduce'): Promise<PieceRow[]> {
        const result: PieceRow[] = [];
        for (let offset = 0;; offset += 100) {
            const rows = await this.owner(this.db.selectFrom('youtube_analysis_piece').selectAll(), scope)
                .where('batch_id', '=', id).where('piece_kind', '=', kind).orderBy('piece_key', 'asc').offset(offset).limit(100).execute();
            result.push(...rows);
            if (rows.length < 100)
                return result;
        }
    }
    async saveSource(scope: Scope, input: Acquisition, assets: {
        original: SavedAsset;
        text: SavedAsset;
    }, preferences: string[]): Promise<SourceRevision> {
        const identity = sha256(JSON.stringify([input.source.video_id, input.source.kind, input.source.content_sha256, input.source.source_sha256, input.source.retrieved_at, preferences]));
        await this.db.insertInto('youtube_source_revision').values({ id: randomUUID(), tenant_id: scope.tenantId, owner_user_id: scope.userId,
            video_id: input.source.video_id, identity_hash: identity, preferences_hash: sha256(JSON.stringify(preferences)), source_json: j(input.source),
            text_asset_id: assets.text.asset_id, text_asset_version_id: assets.text.asset_version_id,
            original_asset_id: assets.original.asset_id, original_asset_version_id: assets.original.asset_version_id })
            .onConflict((oc: any) => oc.columns(['tenant_id', 'owner_user_id', 'identity_hash']).doNothing()).execute();
        const row = await this.owner(this.db.selectFrom('youtube_source_revision').selectAll(), scope).where('identity_hash', '=', identity).executeTakeFirstOrThrow();
        return this.getSource(scope, row.id);
    }
    async createBatch(scope: Scope, request: BatchRequest, settings: Settings, key: string, agentRun: string | null = null, retryOf?: string): Promise<BatchRow> {
        const hash = sha256(JSON.stringify(request));
        return this.db.transaction().execute(async (trx) => {
            const candidate = randomUUID();
            await trx.insertInto('youtube_batch').values({ id: candidate, tenant_id: scope.tenantId, owner_user_id: scope.userId,
                idempotency_key: key, request_hash: hash, request_json: j(request), settings_json: j(settings), agent_session_run_id: agentRun })
                .onConflict((oc: any) => oc.columns(['tenant_id', 'owner_user_id', 'idempotency_key']).doNothing()).execute();
            const row = await this.owner(trx.selectFrom('youtube_batch').selectAll(), scope).where('idempotency_key', '=', key).executeTakeFirstOrThrow();
            if (row.request_hash !== hash || row.agent_session_run_id !== agentRun)
                throw new YouTubeError('IDEMPOTENCY_CONFLICT');
            let priorAudio: Array<{
                video_id: string;
                audio_receipt_json: DownloadedAudio | null;
            }> = [];
            if (retryOf) {
                const parent = await this.owner(trx.selectFrom('youtube_batch').select('id'), scope).where('id', '=', retryOf).executeTakeFirst();
                if (!parent)
                    throw new YouTubeError('NOT_FOUND');
                priorAudio = await this.owner(trx.selectFrom('youtube_batch_item').select(['video_id', 'audio_receipt_json']), scope).where('batch_id', '=', retryOf).execute();
            }
            if (row.id === candidate)
                for (let i = 0; i < request.urls.length; i++) {
                    await trx.insertInto('youtube_batch_item').values({ tenant_id: scope.tenantId, owner_user_id: scope.userId, batch_id: row.id, item_index: i, video_id: request.urls[i], audio_receipt_json: j(priorAudio.find(a => a.video_id === request.urls[i])?.audio_receipt_json ?? null) }).execute();
                }
            return row as BatchRow;
        });
    }
    async batch(scope: Scope, id: string): Promise<BatchRow> {
        const row = await this.owner(this.db.selectFrom('youtube_batch').selectAll(), scope).where('id', '=', id).executeTakeFirst();
        if (!row)
            throw new YouTubeError('NOT_FOUND');
        return row as BatchRow;
    }
    async batches(scope: Scope, offset: number, limit: number): Promise<BatchRow[]> {
        return this.owner(this.db.selectFrom('youtube_batch').selectAll(), scope).orderBy('created_at', 'desc').orderBy('id', 'desc').offset(offset).limit(limit).execute();
    }
    async bindPlanner(scope: Scope, id: string, runId: string): Promise<void> {
        const r = await this.owner(this.db.updateTable('youtube_batch').set({ workplanner_run_id: runId, updated_at: new Date() }), scope)
            .where('id', '=', id).where((eb: any) => eb.or([eb('workplanner_run_id', 'is', null), eb('workplanner_run_id', '=', runId)])).returning('id').executeTakeFirst();
        if (!r)
            throw new YouTubeError('IDEMPOTENCY_CONFLICT');
    }
    async items(scope: Scope, id: string, offset = 0, limit = 50): Promise<ItemRow[]> {
        await this.batch(scope, id);
        return this.owner(this.db.selectFrom('youtube_batch_item').selectAll(), scope).where('batch_id', '=', id).orderBy('item_index', 'asc').offset(offset).limit(limit).execute();
    }
    async allItems(scope: Scope, id: string): Promise<ItemRow[]> {
        const out: ItemRow[] = [];
        for (let offset = 0;; offset += 100) {
            const page = await this.items(scope, id, offset, 100);
            out.push(...page);
            if (page.length < 100)
                return out;
        }
    }
    async nextItem(scope: Scope, id: string): Promise<ItemRow | null> {
        return await this.owner(this.db.selectFrom('youtube_batch_item').selectAll(), scope).where('batch_id', '=', id).where('status', '=', 'pending').orderBy('item_index', 'asc').executeTakeFirst() ?? null;
    }
    async fenced<T>(scope: Scope, fence: NodeFence, fn: (trx: Kysely<any>) => Promise<T>): Promise<T> {
        return this.db.transaction().execute(async (trx) => {
            // Match canonical WorkPlanner's row lock order: run before node.
            const run = await trx.selectFrom('workplanner_run').selectAll().where('tenant_id', '=', scope.tenantId).where('requested_by', '=', scope.userId).where('id', '=', fence.runId).forUpdate().executeTakeFirst();
            if (!run || run.requested_by !== scope.userId || run.cancel_requested_at)
                throw new YouTubeError('CANCELLED');
            const node = await trx.selectFrom('workplanner_node').selectAll().where('tenant_id', '=', scope.tenantId).where('id', '=', fence.nodeId).where('run_id', '=', fence.runId).forUpdate().executeTakeFirst();
            if (!node || node.status !== 'running' || node.lease_owner !== fence.leaseOwner || String(node.lease_generation) !== String(fence.leaseGeneration))
                throw new YouTubeError('CANCELLED');
            return fn(trx as Kysely<any>);
        });
    }
    async updateItem(scope: Scope, id: string, index: number, patch: Record<string, unknown>, fence: NodeFence): Promise<void> {
        await this.fenced(scope, fence, async (trx) => { await this.owner(trx.updateTable('youtube_batch_item').set({ ...patch, updated_at: new Date() }), scope).where('batch_id', '=', id).where('item_index', '=', index).execute(); });
    }
    async patchBatch(scope: Scope, id: string, patch: Record<string, unknown>, fence?: NodeFence): Promise<void> {
        const write = async (trx: Kysely<any>) => { await this.owner(trx.updateTable('youtube_batch').set({ ...patch, updated_at: new Date() }), scope).where('id', '=', id).execute(); };
        if (fence)
            await this.fenced(scope, fence, write);
        else
            await write(this.db);
    }
    async piece(scope: Scope, id: string, key: string): Promise<PieceRow | null> {
        return await this.owner(this.db.selectFrom('youtube_analysis_piece').selectAll(), scope).where('batch_id', '=', id).where('piece_key', '=', key).executeTakeFirst() ?? null;
    }
    async savePiece(scope: Scope, id: string, piece: PieceRow, fence: NodeFence): Promise<void> {
        await this.fenced(scope, fence, async (trx) => {
            await trx.insertInto('youtube_analysis_piece').values({ ...piece, tenant_id: scope.tenantId, owner_user_id: scope.userId, batch_id: id, result_json: j(piece.result_json), usage_json: j(piece.usage_json) })
                .onConflict((oc: any) => oc.columns(['batch_id', 'piece_key']).doNothing()).execute();
            const row = await this.owner(trx.selectFrom('youtube_analysis_piece').select('input_hash'), scope).where('batch_id', '=', id).where('piece_key', '=', piece.piece_key).executeTakeFirstOrThrow();
            if (row.input_hash !== piece.input_hash)
                throw new YouTubeError('IDEMPOTENCY_CONFLICT');
        });
    }
}
export { j as youtubeJson };
