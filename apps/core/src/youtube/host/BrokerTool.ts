import * as agentSessionRepository from '../../db/repositories/agentSession'
import { createHash } from 'node:crypto';
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared';
import { CapabilityGraphSnapshotService } from '../../toolbroker/capabilities/CapabilityGraphSnapshotService';
import { getToolBrokerCapabilityOwner } from '../../toolbroker/governance/CapabilityOwnershipRegistry';
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService';
import { CAPABILITY, VERSION, type Scope, type Ingress } from '../contracts';
import { YouTubeError, safeError } from '../errors';
import { normalizeVideoList } from '../url';
import { YouTubeBrokerService } from './BrokerService';

const URL_CONFLICT_REASON = 'url and youtube_request.urls must select the same single video; use only youtube_request.urls for multiple videos.';
const URL_MISSING_REASON = 'Provide url or youtube_request.urls.';
/** One canonical native owner, behind the existing connected_system_read surface. */
function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export async function executeYouTubeTool(ctx: CanonicalAgentExecutorContext, ensureChatSession: () => Promise<{
    sessionId: string;
    owned: boolean;
}>): Promise<Record<string, unknown>> {
    try {
        const p = ctx.parsed.data as Record<string, unknown>, r = ctx.input.runtime;
        if (!ctx.input.userId || !r?.sessionId || !r.runId || !r.capabilityGraphSnapshotId)
            throw new YouTubeError('SOURCE_NOT_ACCESSIBLE');
        const graph = await new CapabilityGraphSnapshotService(ctx.db as any).getSnapshotById(ctx.input.tenantId, r.capabilityGraphSnapshotId);
        const capabilities = [
            ...(Array.isArray(graph?.manifest.capabilities) ? graph.manifest.capabilities : []),
            ...(Array.isArray(graph?.manifest.internal_capabilities) ? graph.manifest.internal_capabilities : []),
        ].map(record);
        const cap = capabilities.find((entry) => entry.id === CAPABILITY && entry.version === VERSION);
        const rollout = record(cap?.rollout), invocation = record(cap?.invocation);
        const tools = Array.isArray(cap?.tools) ? cap.tools : [];
        const exactTool = tools.includes('connected_system_read') || invocation.tool === 'connected_system_read';
        const owner = getToolBrokerCapabilityOwner(CAPABILITY, VERSION);
        if (!cap || cap.available !== true || !exactTool || rollout.execution_allowed !== true ||
            owner?.owner_module !== 'apps/core/src/youtube/host/BrokerService.ts' || owner.exposure !== 'runtime' || owner.execution_entrypoints.join(',') !== 'connected_system_read')
            throw new YouTubeError('DISABLED');
        await new ToolBrokerRolloutService(ctx.db as any).assertExecutionAllowed(ctx.input.tenantId, CAPABILITY, VERSION);
        if (p.capability_version !== undefined && p.capability_version !== VERSION)
            throw new YouTubeError('INVALID_INPUT');
        if (p.entity !== 'video')
            throw new YouTubeError('INVALID_INPUT', { field: 'entity' });
        const scope: Scope = { tenantId: ctx.input.tenantId, userId: ctx.input.userId, traceId: r.runId };
        const service = new YouTubeBrokerService(ctx.db as any);
        if (p.mode === 'source' || p.mode === 'result') {
            if (typeof p.record_ref !== 'string' || (p.read_cursor !== undefined && typeof p.read_cursor !== 'string'))
                throw new YouTubeError('INVALID_INPUT');
            return p.mode === 'source' ? service.readSource(scope, p.record_ref, p.read_cursor as string | undefined) : service.readResult(scope, p.record_ref, p.read_cursor as string | undefined);
        }
        if (p.mode !== 'import' && p.mode !== 'analyze')
            throw new YouTubeError('INVALID_INPUT');
        const sub = (p.youtube_request ?? {}) as Record<string, unknown>;
        if (p.url === undefined && sub.urls === undefined)
            throw new YouTubeError('INVALID_INPUT', { reason: URL_MISSING_REASON });
        let urls = sub.urls ?? [p.url];
        if (p.url !== undefined && sub.urls !== undefined) {
            const selected = normalizeVideoList([p.url] as string[]);
            const batch = normalizeVideoList(sub.urls as string[]);
            if (batch.length !== 1 || batch[0] !== selected[0])
                throw new YouTubeError('INVALID_INPUT', { reason: URL_CONFLICT_REASON });
            // Preserve the sole-url request shape and its durable key for redundant selections.
            urls = [p.url];
        }
        // Ingress is resolved from the persisted session, not guessed from an arbitrary payload.
        const session = await agentSessionRepository.getBrokerIngressSession({ tenantId: scope.tenantId, ...( ctx.db.isTransaction ? { trx: ctx.db as never } : {}) }, r.sessionId);
        const ingress: Ingress = r.chatThreadId ? 'chat' : session?.session_type === 'chore' ? 'chore' : 'task';
        const request = { urls, question: p.question,
            outputs: p.mode === 'import' ? [] : sub.outputs, language_preferences: sub.language_preferences,
            refresh: sub.refresh ?? false, create_document: false };
        const key = 'youtube:' + createHash('sha256').update(JSON.stringify([r.sessionId, r.runId, request])).digest('hex');
        const brokerSession = r.chatThreadId ? await ensureChatSession() : null;
        return service.start(scope, request, key, { sessionId: r.sessionId, runId: r.runId,
            graphSnapshotId: r.capabilityGraphSnapshotId, brokerSessionId: brokerSession?.sessionId, ingress });
    }
    catch (error) {
        // Source/SQL errors are never emitted verbatim into the model transcript.
        const failure = safeError(error);
        // Only these local, fixed input corrections are safe to expose; never arbitrary details.
        const reason = error instanceof YouTubeError && error.code === 'INVALID_INPUT' &&
            (error.details.reason === URL_CONFLICT_REASON || error.details.reason === URL_MISSING_REASON)
            ? error.details.reason : undefined;
        return { status: 'failed', error: { ...failure, ...(reason ? { reason } : {}) }, complete_for_request: false,
            recovery: 'Inspect the run/source status. Do not interpret this error as absence of video content.' };
    }
}
