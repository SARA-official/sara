import type { Source } from './contracts';
export function timeLabel(ms: number | null): string {
    if (ms === null)
        return 'Zeitmarke nicht verfügbar';
    const n = Math.floor(ms / 1000);
    return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, '0')).join(':');
}
export function sourceText(source: Source): string {
    const header = [source.title, source.url, `Quelle: ${source.kind}; Sprache: ${source.language ?? 'unbekannt'}`, `Original SHA-256: ${source.source_sha256}`, ...source.limitations, ''];
    const cues = source.segments.map(s => `[${timeLabel(s.start_ms)}] (${s.id}; ${s.timing}) ${s.text}`);
    const gaps = source.gaps.map(g => `FEHLENDE PASSAGE [${timeLabel(g.from_ms)}–${timeLabel(g.to_ms)}]: ${g.reason}`);
    return [...header, ...cues, ...gaps].join('\n');
}
