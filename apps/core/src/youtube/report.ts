import type { Analysis, EvidenceRef, SourceRevision } from './contracts';
import { timestampUrl } from './url';
import { YouTubeError } from './errors';
export function evidenceText(refs: EvidenceRef[], sources: SourceRevision[]): string {
    return refs.map(ref => {
        const s = sources.find(s => s.id === ref.source_revision_id);
        if (!s)
            throw new YouTubeError('EVIDENCE_INVALID');
        const segments = ref.segment_ids.map(id => s.segments.find(p => p.id === id));
        if (segments.some(s => !s))
            throw new YouTubeError('EVIDENCE_INVALID');
        const timed = segments.map(s => s!.start_ms).filter((v): v is number => v !== null);
        const url = timestampUrl(s.video_id, timed.length ? Math.min(...timed) : null) ?? s.url;
        return `${url} · Revision ${s.id} · Segmente ${ref.segment_ids.join(', ')}${timed.length ? '' : ' · ohne präzise Zeitmarke'}`;
    }).join('\n');
}
export function reportMarkdown(analysis: Analysis, sources: SourceRevision[]): string {
    const out = ['# YouTube-Analyse', '', `Vollständige Quellenabdeckung: ${analysis.coverage.complete ? 'Ja' : 'Nein'}`, '', '## Zusammenfassung', '', analysis.summary];
    for (const [heading, items] of [
        ['Details', analysis.details.map(x => `${x.heading}\n\n${x.text}\n\n${evidenceText(x.evidence, sources)}`)],
        ['Liste', analysis.list.map(x => `${x.text}\n\n${evidenceText(x.evidence, sources)}`)],
        ['Checkliste', analysis.checklist.map(x => `- [ ] ${x.text}\n\n${evidenceText(x.evidence, sources)}`)],
        ['Vergleich', analysis.comparison.map(x => `${x.topic}\n\n${x.text}\n\n${evidenceText(x.evidence, sources)}`)],
        ['Aufgabenvorschläge', analysis.task_candidates.map(x => `${x.title}\n\n${x.description}\n\nDefinition of Done: ${x.definition_of_done ?? 'Nicht vorgegeben'}\n\n${evidenceText(x.evidence, sources)}`)],
        ['Aussagen und Zuordnung', analysis.findings.map(x => `${x.attribution === 'video_author' ? 'Aussage des Videoautors' : 'SARA-Ableitung'}: ${x.text}\n\n${evidenceText(x.evidence, sources)}`)],
    ] as Array<[
        string,
        string[]
    ]>)
        if (items.length)
            out.push('', `## ${heading}`, '', ...items.flatMap(x => [x, '']));
    out.push('', '## Quellen', '', ...sources.map(s => `${s.title} · ${s.kind} · ${s.language ?? 'unbekannt'}\n${s.url}\nRevision ${s.id}; SHA-256 ${s.source_sha256}`));
    if (analysis.limitations.length)
        out.push('', '## Grenzen und Lücken', '', ...analysis.limitations);
    return out.join('\n') + '\n';
}
export interface DocumentSource {
    schema: 'document.v1';
    title: string;
    locale: string;
    template: string;
    template_version: number;
    blocks: Array<{
        block: 'heading';
        level: number;
        text: string;
    } | {
        block: 'paragraph';
        text: string;
    }>;
}
/** Split into explicitly numbered volumes, never truncate to the artifact service's 1 MiB bound. */
export function documentVolumes(markdown: string, title = 'YouTube-Analyse'): DocumentSource[] {
    const paragraphs: string[] = [];
    for (const paragraph of markdown.split(/\n\n/)) {
        if (!paragraph)
            continue;
        for (let from = 0; from < paragraph.length;) {
            let to = Math.min(from + 18000, paragraph.length);
            if (to < paragraph.length && /[\uD800-\uDBFF]/.test(paragraph[to - 1]!))
                to--;
            paragraphs.push(paragraph.slice(from, to));
            from = to;
        }
    }
    const make = (): DocumentSource => ({ schema: 'document.v1', title, locale: 'de', template: 'report', template_version: 1, blocks: [] });
    const volumes: DocumentSource[] = [];
    let current = make();
    for (const text of paragraphs) {
        const block = { block: 'paragraph' as const, text };
        if (current.blocks.length >= 1000 || Buffer.byteLength(JSON.stringify({ ...current, blocks: [...current.blocks, block] })) > 800000) {
            volumes.push(current);
            current = make();
        }
        current.blocks.push(block);
    }
    if (current.blocks.length)
        volumes.push(current);
    return volumes.map((v, i) => ({ ...v, title: volumes.length > 1 ? `${title} – Teil ${i + 1}/${volumes.length}` : title }));
}
