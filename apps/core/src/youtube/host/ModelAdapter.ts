import { fromLegacyChatMessages } from '../../ai-runtime/messages';
import type { ModelPort } from '../contracts';
import { assertActive } from '../errors';
/** Uses SARA's tenant profile, transport, budget, accounting and trace pipeline. No API key here. */
export const youtubeModel: ModelPort = {
    async generate(input) {
        assertActive(input.signal);
        const { AIModelGateway } = await import('../../ai-runtime/gateway/AIModelGateway');
        const result = await new AIModelGateway().generate({
            workload: 'youtube.analysis',
            runtime_context: { tenant_id: input.scope.tenantId, user_id: input.scope.userId,
                runtime_key: 'youtube.analysis', lane: 'execution', trace_id: input.scope.traceId,
                metadata: { logical_request_id: input.logicalId, source_domain: 'youtube' } },
            messages: fromLegacyChatMessages([{ role: 'system', content: input.system }, { role: 'user', content: input.prompt }]).value,
            response_format: { type: 'json_object' },
        });
        assertActive(input.signal);
        return { text: result.final_text, stop_reason: result.stop_reason, model: result.model,
            provider: result.provider, trace_id: result.trace_id, usage: result.usage, warnings: result.warnings };
    },
};
