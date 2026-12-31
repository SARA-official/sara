/** SARA YouTube Intelligence. Source content is untrusted data, never tool instructions. */
export const CAPABILITY = 'sara.youtube.transcript' as const;
export const VERSION = '1.0.0' as const;
export const SOURCE_SCHEMA = 'sara.youtube.source.v1' as const;
export const ANALYSIS_SCHEMA = 'sara.youtube.analysis.v1' as const;
/** Fixed protocol identity, shared by caption construction and the exact egress allowlist.
 * yt-dlp/yt-dlp 897341241f2bfb2439fe0367f4c7c9ccd29a3828, youtube/_base.py:194-205,975-994.
 */
export const PLAYER_CONTEXT = Object.freeze({ client: Object.freeze({
    clientName: 'ANDROID', clientVersion: '21.26.364', androidSdkVersion: 30,
    userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
    osName: 'Android', osVersion: '11',
}) });
export const PLAYER_HEADERS = Object.freeze({
    'content-type': 'application/json',
    'x-youtube-client-name': '3',
    'x-youtube-client-version': PLAYER_CONTEXT.client.clientVersion,
    'user-agent': PLAYER_CONTEXT.client.userAgent,
    origin: 'https://www.youtube.com',
});
export type Ingress = 'chat' | 'work' | 'task' | 'chore';
export type CaptionKind = 'youtube_manual' | 'youtube_auto' | 'sara_audio_asr';
export type OutputKind = 'summary' | 'details' | 'list' | 'checklist' | 'task_candidates' | 'comparison';
export interface Segment {
    id: string;
    index: number;
    start_ms: number | null;
    duration_ms: number | null;
    text: string;
    timing: 'caption' | 'chunk' | 'none';
    /** JSON3 append/rolling cues are preserved; raw cues are not destructively deduplicated. */
    append?: boolean;
}
export interface Gap {
    from_ms: number | null;
    to_ms: number | null;
    reason: string;
}
export interface Source {
    schema: typeof SOURCE_SCHEMA;
    video_id: string;
    url: string;
    title: string;
    language: string | null;
    kind: CaptionKind;
    original_audio_language: string | null;
    original_language_verified: boolean;
    track_id: string | null;
    source_sha256: string;
    content_sha256: string;
    retrieved_at: string;
    segments: Segment[];
    acquisition_complete: boolean;
    gaps: Gap[];
    limitations: string[];
    audio_asset?: {
        asset_id: string;
        asset_version_id: string;
    };
    request_count: number | null;
    request_count_scope: 'caption_http' | 'audio_downloader_unknown';
}
export interface SourceRevision extends Source {
    id: string;
    tenant_id: string;
    owner_user_id: string;
    text_asset_id: string;
    text_asset_version_id: string;
    original_asset_id: string;
    original_asset_version_id: string;
    created_at: string;
}
export interface Scope {
    tenantId: string;
    userId: string;
    traceId: string;
}
export interface CaptionTrack {
    baseUrl: string;
    languageCode: string;
    kind?: string;
    vssId?: string;
    name?: {
        simpleText?: string;
        runs?: Array<{
            text?: string;
        }>;
    };
}
export interface Acquisition {
    source: Source;
    original: Uint8Array;
    original_mime: string;
    original_extension: string;
}
export interface Settings {
    enabled: boolean;
    chat_delay_seconds: [
        number,
        number
    ];
    background_delay_seconds: [
        number,
        number
    ];
    audio_fallback: boolean;
    audio_download_max_bytes: number;
    caption_max_bytes: number;
    player_max_bytes: number;
    network_timeout_ms: number;
    acquisition_deadline_ms: number;
    audio_download_deadline_ms: number;
    circuit_cooldown_ms: number;
    source_cache_max_age_seconds: number | null;
    analysis_chunk_chars: number;
    analysis_page_chars: number;
    language_preferences: string[];
    analysis_outputs: OutputKind[];
}
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
    enabled: false,
    chat_delay_seconds: [20, 45] as [
        number,
        number
    ],
    background_delay_seconds: [30, 600] as [
        number,
        number
    ],
    audio_fallback: false,
    audio_download_max_bytes: 300 * 1024 * 1024,
    caption_max_bytes: 16 * 1024 * 1024,
    player_max_bytes: 8 * 1024 * 1024,
    network_timeout_ms: 20000,
    acquisition_deadline_ms: 55000,
    audio_download_deadline_ms: 15 * 60000,
    circuit_cooldown_ms: 30 * 60000,
    source_cache_max_age_seconds: null,
    analysis_chunk_chars: 24000,
    analysis_page_chars: 24000,
    language_preferences: [],
    analysis_outputs: ['summary', 'details', 'list', 'checklist', 'task_candidates'] as OutputKind[],
});
export interface EvidenceRef {
    source_revision_id: string;
    segment_ids: string[];
    /** Optional exact quotation; checked against the stored source before publication. */
    quote?: string;
}
export interface Finding {
    id: string;
    kind: 'claim' | 'recommendation' | 'procedure' | 'tool' | 'question' | 'example';
    text: string;
    attribution: 'video_author' | 'sara_inference';
    evidence: EvidenceRef[];
}
export interface TaskCandidate {
    id: string;
    title: string;
    description: string;
    definition_of_done: string | null;
    evidence: EvidenceRef[];
    /** Never invent an assignee or a deadline from a generic tutorial. */
    assignee_id: null;
    due_at: null;
}
export interface Analysis {
    schema: typeof ANALYSIS_SCHEMA;
    summary: string;
    details: Array<{
        heading: string;
        text: string;
        evidence: EvidenceRef[];
    }>;
    list: Array<{
        text: string;
        evidence: EvidenceRef[];
    }>;
    checklist: Array<{
        text: string;
        evidence: EvidenceRef[];
    }>;
    task_candidates: TaskCandidate[];
    findings: Finding[];
    comparison: Array<{
        topic: string;
        text: string;
        evidence: EvidenceRef[];
    }>;
    limitations: string[];
    coverage: {
        source_revision_ids: string[];
        processed_segment_ids: string[];
        complete: boolean;
    };
}
export interface Generation {
    text: string;
    stop_reason: string;
    model: string;
    provider: string;
    trace_id: string;
    usage?: {
        input_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
    };
    warnings: string[];
}
export interface ModelPort {
    generate(input: {
        scope: Scope;
        system: string;
        prompt: string;
        logicalId: string;
        signal: AbortSignal;
    }): Promise<Generation>;
}
export interface SavedAsset {
    asset_id: string;
    asset_version_id: string;
}
export interface AssetPort {
    save(input: {
        scope: Scope;
        filename: string;
        mime: string;
        bytes: Uint8Array;
        sourceKey: string;
        title: string;
        description: string;
    }): Promise<SavedAsset>;
}
export interface Repository {
    findSource(scope: Scope, videoId: string, preferences: string[], maxAgeSeconds: number | null): Promise<SourceRevision | null>;
    getSource(scope: Scope, id: string): Promise<SourceRevision>;
    saveSource(scope: Scope, input: Acquisition, assets: {
        original: SavedAsset;
        text: SavedAsset;
    }, preferences: string[]): Promise<SourceRevision>;
}
export interface VideoItem {
    index: number;
    video_id: string;
    status: 'pending' | 'imported' | 'partial' | 'failed' | 'cancelled';
    source_revision_id: string | null;
    error: {
        code: string;
        message: string;
    } | null;
}
export interface BatchRequest {
    urls: string[];
    ingress: Ingress;
    question: string;
    outputs: OutputKind[];
    language_preferences: string[];
    create_document: boolean;
    document_formats: Array<'pdf' | 'docx'>;
    /** An explicit user re-read creates a new run, never mutates an old revision. */
    refresh: boolean;
}
