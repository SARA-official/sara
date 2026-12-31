import { createHash } from 'node:crypto';
import { PLAYER_CONTEXT, PLAYER_HEADERS, SOURCE_SCHEMA, type Acquisition, type CaptionTrack, type Segment, type Settings } from './contracts';
import { YouTubeError, retryAfter, assertActive } from './errors';
import { canonicalVideoUrl, captionUrl, videoId } from './url';
export const EXTRACTOR_VERSION = 'sara.youtube.innertube-json3.v1';
const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
export { PLAYER_CONTEXT } from './contracts';
export type FetchPort = (input: string, init: RequestInit) => Promise<Response>;
export type XmlCaptionParser = (raw: string) => Array<Omit<Segment, 'id' | 'index'>>;
export interface HttpEvent {
    method: string;
    path: 'player' | 'timedtext';
    status: number | null;
    elapsed_ms: number;
    bytes: number;
}
export function sha256(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
function record(v: unknown): Record<string, unknown> | null { return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; }
function finiteTime(v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isSafeInteger(Math.round(v)))
        throw new YouTubeError('CAPTIONS_INVALID');
    return Math.round(v);
}
export function parseCaptionPayload(raw: string, parseXml?: XmlCaptionParser): Segment[] {
    if (raw.trimStart().startsWith('<')) {
        if (!parseXml)
            throw new YouTubeError('CAPTIONS_INVALID');
        return assignSegmentIds(parseXml(raw));
    }
    let body: Record<string, unknown> | null;
    try {
        body = record(JSON.parse(raw.trim()));
    }
    catch {
        throw new YouTubeError('CAPTIONS_INVALID');
    }
    if (!body || !Array.isArray(body.events))
        throw new YouTubeError('CAPTIONS_INVALID');
    const result: Array<Omit<Segment, 'id' | 'index'>> = [];
    for (const v of body.events) {
        const event = record(v);
        if (!event)
            throw new YouTubeError('CAPTIONS_INVALID');
        // Window positioning events carry no text and are not caption cues.
        if (event.segs === undefined)
            continue;
        if (!Array.isArray(event.segs))
            throw new YouTubeError('CAPTIONS_INVALID');
        const parts: string[] = [];
        for (const entry of event.segs) {
            const segment = record(entry);
            if (!segment || typeof segment.utf8 !== 'string')
                throw new YouTubeError('CAPTIONS_INVALID');
            parts.push(segment.utf8);
        }
        const text = parts.join('');
        if (text.length === 0)
            continue;
        result.push({
            start_ms: finiteTime(event.tStartMs),
            duration_ms: event.dDurationMs === undefined ? null : finiteTime(event.dDurationMs),
            text,
            timing: 'caption',
            ...(event.aAppend === 1 ? { append: true } : {}),
        });
    }
    if (!result.some(cue => cue.text.trim()))
        throw new YouTubeError('CAPTIONS_EMPTY');
    return assignSegmentIds(result);
}
export function assignSegmentIds(items: Array<Omit<Segment, 'id' | 'index'>>): Segment[] {
    if (!items.length)
        throw new YouTubeError('CAPTIONS_EMPTY');
    return items.map((item, index) => ({ ...item, index, id: `s${index}-${sha256(JSON.stringify(item)).slice(0, 12)}` }));
}
export function selectTrack(tracks: CaptionTrack[], preferences: string[] = []): CaptionTrack {
    if (!tracks.length)
        throw new YouTubeError('NO_CAPTIONS');
    const pref = preferences.map(s => s.toLowerCase());
    const rank = (t: CaptionTrack) => {
        const i = pref.indexOf(t.languageCode.toLowerCase());
        return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    // Kind outranks language: this is the owner's explicit manual-first decision.
    const pool = tracks.some(t => t.kind !== 'asr') ? tracks.filter(t => t.kind !== 'asr') : tracks;
    return [...pool].sort((a, b) => rank(a) - rank(b) ||
        a.languageCode.localeCompare(b.languageCode) || (a.vssId ?? '').localeCompare(b.vssId ?? ''))[0]!;
}
export class CaptionExtractor {
    constructor(private readonly http: FetchPort = fetch, private readonly xml?: XmlCaptionParser, private readonly observe: (event: HttpEvent) => void = () => { }) { }
    async acquire(input: {
        id: string;
        settings: Settings;
        preferences?: string[];
        signal: AbortSignal;
    }): Promise<Acquisition> {
        const id = videoId(input.id);
        const settings = input.settings;
        let requestCount = 0;
        const fullSignal = AbortSignal.any([input.signal, AbortSignal.timeout(settings.acquisition_deadline_ms)]);
        const request = async (url: string, path: HttpEvent['path'], init: RequestInit, limit: number): Promise<string> => {
            assertActive(fullSignal);
            const started = Date.now();
            requestCount++;
            const signal = AbortSignal.any([fullSignal, AbortSignal.timeout(settings.network_timeout_ms)]);
            let status: number | null = null;
            let byteCount = 0;
            let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
            try {
                const response = await this.http(url, { ...init, redirect: 'manual', signal });
                status = response.status;
                if (status >= 300 && status < 400) {
                    await response.body?.cancel();
                    throw new YouTubeError('UNSAFE_REDIRECT');
                }
                if (status === 429) {
                    await response.body?.cancel();
                    throw new YouTubeError('RATE_LIMITED', {}, retryAfter(response.headers.get('retry-after')));
                }
                if (status === 403) {
                    await response.body?.cancel();
                    throw new YouTubeError('SOURCE_BLOCKED', { acquisition_stage: path === 'player' ? 'player_http' : 'timedtext_http', http_status: 403 });
                }
                if (status === 401) {
                    await response.body?.cancel();
                    throw new YouTubeError('ACCESS_REQUIRED');
                }
                if (!response.ok) {
                    await response.body?.cancel();
                    throw new YouTubeError('NETWORK_FAILED', { status });
                }
                const declared = Number(response.headers.get('content-length'));
                if (Number.isFinite(declared) && declared > limit) {
                    await response.body?.cancel();
                    throw new YouTubeError('BODY_LIMIT_EXCEEDED', { limit_bytes: limit });
                }
                if (!response.body)
                    throw new YouTubeError('CAPTIONS_EMPTY');
                reader = response.body.getReader();
                const chunks: Uint8Array[] = [];
                while (true) {
                    assertActive(signal);
                    const { value, done } = await reader.read();
                    if (done)
                        break;
                    byteCount += value.byteLength;
                    if (byteCount > limit)
                        throw new YouTubeError('BODY_LIMIT_EXCEEDED', { limit_bytes: limit });
                    chunks.push(value);
                }
                assertActive(signal);
                // A fatal decoder catches invalid UTF-8 rather than silently replacing source bytes.
                const bytes = Buffer.concat(chunks);
                return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            }
            catch (error) {
                try {
                    await reader?.cancel();
                }
                catch { /* transport already closed */ }
                if (error instanceof YouTubeError)
                    throw error;
                if (input.signal.aborted)
                    throw new YouTubeError('CANCELLED');
                if (signal.aborted)
                    throw new YouTubeError('NETWORK_TIMEOUT');
                throw new YouTubeError('NETWORK_FAILED');
            }
            finally {
                reader?.releaseLock();
                // Observability must never alter the result or include a signed URL/source text.
                try {
                    this.observe({ method: init.method ?? 'GET', path, status, bytes: byteCount, elapsed_ms: Date.now() - started });
                }
                catch { /* metrics are best effort */ }
            }
        };
        const rawPlayer = await request(PLAYER_URL, 'player', {
            method: 'POST', headers: PLAYER_HEADERS,
            body: JSON.stringify({ context: PLAYER_CONTEXT, videoId: id }),
        }, settings.player_max_bytes);
        let player: Record<string, unknown> | null;
        try {
            player = record(JSON.parse(rawPlayer.trim()));
        }
        catch {
            throw new YouTubeError('PLAYER_RESPONSE_INVALID');
        }
        const playability = record(player?.playabilityStatus);
        if (!playability || typeof playability.status !== 'string')
            throw new YouTubeError('PLAYER_RESPONSE_INVALID');
        if (playability.status !== 'OK') {
            const reason = typeof playability.reason === 'string' ? playability.reason : '';
            if (/bot|unusual traffic|captcha/i.test(reason))
                throw new YouTubeError('SOURCE_BLOCKED', { acquisition_stage: 'player_playability',
                    player_status: playability.status,
                    block_reason: /captcha/i.test(reason) ? 'captcha' : /unusual traffic/i.test(reason) ? 'unusual_traffic' : 'bot_check',
                });
            if (playability.status === 'LOGIN_REQUIRED' || playability.status === 'AGE_CHECK_REQUIRED')
                throw new YouTubeError('ACCESS_REQUIRED');
            throw new YouTubeError('VIDEO_UNAVAILABLE');
        }
        const details = record(player?.videoDetails);
        if (details?.isLive === true)
            throw new YouTubeError('LIVE_VIDEO_UNSUPPORTED');
        if (details?.videoId !== undefined && details.videoId !== id)
            throw new YouTubeError('PLAYER_RESPONSE_INVALID');
        const captions = record(record(player?.captions)?.playerCaptionsTracklistRenderer);
        if (!captions || captions.captionTracks === undefined || (Array.isArray(captions.captionTracks) && captions.captionTracks.length === 0))
            throw new YouTubeError('NO_CAPTIONS');
        if (!Array.isArray(captions.captionTracks))
            throw new YouTubeError('PLAYER_RESPONSE_INVALID');
        const tracks: CaptionTrack[] = captions.captionTracks.map(value => {
            const t = record(value);
            if (!t || typeof t.baseUrl !== 'string' || typeof t.languageCode !== 'string' || (t.kind !== undefined && typeof t.kind !== 'string'))
                throw new YouTubeError('PLAYER_RESPONSE_INVALID');
            return t as unknown as CaptionTrack;
        });
        // Optional metadata is read from this same response; never an extra API call.
        const originalLanguage = typeof details?.defaultAudioLanguage === 'string' ? details.defaultAudioLanguage : null;
        const preferences = input.preferences?.length ? input.preferences : originalLanguage ? [originalLanguage] : settings.language_preferences;
        const track = selectTrack(tracks, preferences);
        const selectedUrl = captionUrl(track.baseUrl);
        const raw = await request(selectedUrl.href, 'timedtext', { method: 'GET' }, settings.caption_max_bytes);
        const segments = parseCaptionPayload(raw, this.xml);
        const kind = track.kind === 'asr' ? 'youtube_auto' as const : 'youtube_manual' as const;
        return {
            source: {
                schema: SOURCE_SCHEMA, video_id: id, url: canonicalVideoUrl(id),
                title: typeof details?.title === 'string' ? details.title : `YouTube ${id}`,
                language: track.languageCode, kind, original_audio_language: originalLanguage,
                original_language_verified: originalLanguage !== null && originalLanguage.toLowerCase() === track.languageCode.toLowerCase(),
                track_id: track.vssId ?? null, source_sha256: sha256(raw),
                content_sha256: sha256(JSON.stringify({ id, kind, language: track.languageCode, segments })),
                retrieved_at: new Date().toISOString(), segments, acquisition_complete: true, gaps: [],
                limitations: [
                    'Vollständiger abgerufener Caption-Track; keine Garantie, dass jede gesprochene Passage untertitelt wurde.',
                    ...(originalLanguage === null ? ['Originalsprache vom Provider nicht verifiziert.'] : []),
                    ...(kind === 'youtube_auto' ? ['Automatisch erzeugte YouTube-Untertitel können Erkennungsfehler enthalten.'] : []),
                    ...(preferences.length && !preferences.some(p => p.toLowerCase() === track.languageCode.toLowerCase()) ? ['Manuelle Untertitel wurden vor der Sprachpräferenz priorisiert.'] : []),
                ],
                request_count: requestCount, request_count_scope: 'caption_http',
            },
            original: Buffer.from(raw, 'utf8'), original_mime: raw.trimStart().startsWith('<') ? 'application/xml' : 'application/json',
            original_extension: raw.trimStart().startsWith('<') ? 'xml' : 'json',
        };
    }
}
