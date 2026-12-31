import type { Analysis, ModelPort, Scope, SourceRevision } from './contracts';
import { ANALYSIS_SYSTEM, parseAnalysis } from './analysis';
import { YouTubeError, assertActive } from './errors';
import { sha256 } from './captions';
/** Each packet retains typed evidence. The complete map output remains separately persisted. */
export function synthesisPacket(analysis: Analysis) {
    return { summary: analysis.summary, findings: analysis.findings, comparison: analysis.comparison,
        limitations: analysis.limitations };
}
export function synthesisGroups(parts: Analysis[], maxChars = 80000): Analysis[][] {
    const groups: Analysis[][] = [];
    let current: Analysis[] = [];
    let bytes = 0;
    for (const part of parts) {
        const n = JSON.stringify(synthesisPacket(part)).length;
        if (n > maxChars)
            throw new YouTubeError('INPUT_BUDGET_EXCEEDED');
        if (current.length && bytes + n > maxChars) {
            groups.push(current);
            current = [];
            bytes = 0;
        }
        current.push(part);
        bytes += n;
    }
    if (current.length)
        groups.push(current);
    if (parts.length > 1 && groups.length === parts.length)
        throw new YouTubeError('INPUT_BUDGET_EXCEEDED');
    return groups;
}
export async function synthesize(input: {
    model: ModelPort;
    scope: Scope;
    parts: Analysis[];
    sources: SourceRevision[];
    question: string;
    signal: AbortSignal;
    logicalId: string;
}) {
    assertActive(input.signal);
    const packets = input.parts.map(synthesisPacket);
    const result = await input.model.generate({ scope: input.scope, logicalId: input.logicalId, signal: input.signal,
        system: ANALYSIS_SYSTEM + ' Synthesize the supplied, already source-linked findings. Compare sources explicitly. Preserve disagreements and uncertainty. Keep a concise summary. Return empty details/list/checklist/task_candidates because the original map outputs are retained independently. Preserve source evidence for every comparison. Do not remove an essential qualification to make the synthesis shorter.',
        prompt: JSON.stringify({ question: input.question, packets }) });
    assertActive(input.signal);
    if (result.stop_reason !== 'final')
        throw new YouTubeError('MODEL_OUTPUT_INCOMPLETE');
    const analysis = parseAnalysis(result.text, input.sources);
    analysis.limitations.push(...result.warnings);
    return { analysis, inputHash: sha256(JSON.stringify(packets)), usage: { model: result.model, provider: result.provider, trace_id: result.trace_id, ...result.usage } };
}
