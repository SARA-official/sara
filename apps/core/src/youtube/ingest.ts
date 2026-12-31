import type { Acquisition, AssetPort, CaptionKind, Ingress, Repository, Scope, Settings, SourceRevision } from './contracts';
import { SOURCE_SCHEMA } from './contracts';
import { CaptionExtractor, assignSegmentIds, sha256 } from './captions';
import { EgressSerializer, withLease } from './serializer';
import { YouTubeError, assertActive } from './errors';
import { canonicalVideoUrl } from './url';
import { sourceText } from './sourceText';
export interface DownloadedAudio {
    asset_id: string;
    asset_version_id: string;
    title: string;
}
export interface AudioPort {
    download(input: {
        scope: Scope;
        videoId: string;
        settings: Settings;
        signal: AbortSignal;
    }): Promise<DownloadedAudio>;
    transcribe(input: {
        scope: Scope;
        assetId: string;
        signal: AbortSignal;
    }): Promise<{
        status: 'complete' | 'partial';
        text: string;
        language: string | null;
        duration_seconds: number | null;
        segments: Array<{
            index: number;
            from_seconds: number;
            to_seconds: number;
            status: 'ok' | 'missing';
        }>;
        missing_ranges: Array<{
            from_seconds: number;
            to_seconds: number;
            reason: string;
        }>;
        reused: boolean;
    }>;
}
export type ImportResult = {
    status: 'ready';
    source: SourceRevision;
    cache_hit: boolean;
} | {
    status: 'waiting';
    resume_at: string;
    reason: string;
} | {
    status: 'audio_downloaded';
    audio: DownloadedAudio;
};
export class YouTubeIngestService {
    constructor(private readonly captions: CaptionExtractor, private readonly gate: EgressSerializer, private readonly repo: Repository, private readonly assets: AssetPort, private readonly audio: AudioPort) { }
    async import(input: {
        scope: Scope;
        videoId: string;
        requestId: string;
        ingress: Ingress;
        settings: Settings;
        preferences: string[];
        refresh: boolean;
        signal: AbortSignal;
        saveAudioReceipt: (audio: DownloadedAudio) => Promise<void>;
    }): Promise<ImportResult> {
        if (!input.settings.enabled)
            throw new YouTubeError('DISABLED');
        assertActive(input.signal);
        if (!input.refresh) {
            const source = await this.repo.findSource(input.scope, input.videoId, input.preferences, input.settings.source_cache_max_age_seconds);
            if (source) {
                // Resume missing ASR chunks from the persisted audio, without a new YouTube acquisition.
                if (source.kind === 'sara_audio_asr' && !source.acquisition_complete && source.audio_asset && input.settings.audio_fallback) {
                    const audio = { ...source.audio_asset, title: source.title };
                    await input.saveAudioReceipt(audio);
                    return { status: 'audio_downloaded', audio };
                }
                return { status: 'ready', source, cache_hit: true };
            }
        }
        const leaseMs = Math.max(input.settings.audio_download_deadline_ms, input.settings.acquisition_deadline_ms) + 60000;
        const reservation = await this.gate.reserve(input.requestId, input.ingress, leaseMs);
        if (reservation.kind === 'wait')
            return { status: 'waiting', resume_at: new Date(reservation.resumeAt).toISOString(), reason: reservation.reason };
        return withLease({ serializer: this.gate, token: reservation.token, settings: input.settings, signal: input.signal, run: async (signal) => {
                let acquired: Acquisition;
                try {
                    acquired = await this.captions.acquire({ id: input.videoId, settings: input.settings, preferences: input.preferences, signal });
                }
                catch (error) {
                    if (!(error instanceof YouTubeError) || error.code !== 'NO_CAPTIONS')
                        throw error;
                    if (!input.settings.audio_fallback)
                        throw new YouTubeError('AUDIO_FALLBACK_DISABLED');
                    // No subtitle, not a bot/auth/parse error. All downloader HTTP work stays in this lease.
                    const audio = await this.audio.download({ scope: input.scope, videoId: input.videoId, settings: input.settings, signal });
                    assertActive(signal);
                    await input.saveAudioReceipt(audio);
                    return { status: 'audio_downloaded', audio } as ImportResult;
                }
                assertActive(signal);
                return { status: 'ready', source: await this.persist(input.scope, acquired, input.preferences), cache_hit: false } as ImportResult;
            } });
    }
    async transcribe(input: {
        scope: Scope;
        videoId: string;
        audio: DownloadedAudio;
        preferences: string[];
        signal: AbortSignal;
    }): Promise<SourceRevision> {
        // This method performs no YouTube network request and owns no serializer lease.
        const result = await this.audio.transcribe({ scope: input.scope, assetId: input.audio.asset_id, signal: input.signal });
        assertActive(input.signal);
        if (!result.text.trim())
            throw new YouTubeError('CAPTIONS_EMPTY');
        // Preserve source text. Do not invent word-level timestamps from chunk-level ASR output.
        const segments = assignSegmentIds([{ start_ms: null, duration_ms: null, text: result.text, timing: 'none' }]);
        const kind: CaptionKind = 'sara_audio_asr';
        const original = Buffer.from(result.text, 'utf8');
        const acquired: Acquisition = {
            original, original_mime: 'text/plain', original_extension: 'txt',
            source: {
                schema: SOURCE_SCHEMA, video_id: input.videoId, url: canonicalVideoUrl(input.videoId),
                title: input.audio.title, language: result.language, kind, original_audio_language: null,
                original_language_verified: false, track_id: null, source_sha256: sha256(original),
                content_sha256: sha256(JSON.stringify({ segments, language: result.language, kind, gaps: result.missing_ranges })),
                retrieved_at: new Date().toISOString(), segments,
                audio_asset: { asset_id: input.audio.asset_id, asset_version_id: input.audio.asset_version_id },
                acquisition_complete: result.status === 'complete' && result.missing_ranges.length === 0,
                gaps: result.missing_ranges.map(g => ({ from_ms: Math.round(g.from_seconds * 1000), to_ms: Math.round(g.to_seconds * 1000), reason: g.reason })),
                limitations: [
                    'Neu durch SARA transkribiertes Audio, kein originales YouTube-Caption-Track.',
                    'Die vorhandene Audio-Schnittstelle liefert keine zuverlässige Zuordnung jedes Textspans zu einer Zeitmarke. Es werden keine präzisen Video-Zeitlinks erfunden.',
                    ...(result.status === 'partial' ? ['Audio-Transkription enthält ausdrücklich ausgewiesene Lücken.'] : []),
                ], request_count: null, request_count_scope: 'audio_downloader_unknown',
            },
        };
        return this.persist(input.scope, acquired, input.preferences);
    }
    async forgetPending(requestId: string): Promise<void> {
        try {
            await this.gate.cancelPending(requestId);
        }
        catch { /* Cache access must survive a Redis outage; stale queue entries expire. */ }
    }
    private async persist(scope: Scope, acquisition: Acquisition, preferences: string[]): Promise<SourceRevision> {
        const source = acquisition.source;
        const key = `youtube:${scope.userId}:${source.video_id}:${source.content_sha256}:${source.source_sha256}`;
        // Sequential storage is intentional: original bytes must be durable before its derived text.
        const original = await this.assets.save({ scope, filename: `${source.video_id}.original.${acquisition.original_extension}`,
            mime: acquisition.original_mime, bytes: acquisition.original, sourceKey: `${key}:original`,
            title: `${source.title} – Original`, description: `${source.url}\n${source.kind}\nsha256:${source.source_sha256}` });
        const text = await this.assets.save({ scope, filename: `${source.video_id}.transcript.txt`, mime: 'text/plain',
            bytes: Buffer.from(sourceText(source), 'utf8'), sourceKey: `${key}:text`, title: `${source.title} – Transkript`,
            description: `${source.url}\nQuelle: ${source.kind}; ${source.language ?? 'Sprache unbekannt'}; vollständig: ${source.acquisition_complete}` });
        return this.repo.saveSource(scope, acquisition, { original, text }, preferences);
    }
}
