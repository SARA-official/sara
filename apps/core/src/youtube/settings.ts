import { DEFAULT_SETTINGS, type Settings, type Ingress, type OutputKind } from './contracts';
import { YouTubeError } from './errors';
export const OUTPUTS: readonly OutputKind[] = ['summary', 'details', 'list', 'checklist', 'task_candidates', 'comparison'];
const numericBounds: Record<string, [
    number,
    number
]> = {
    audio_download_max_bytes: [1048576, 5120 * 1048576],
    caption_max_bytes: [1024, 128 * 1048576], player_max_bytes: [1024, 32 * 1048576],
    network_timeout_ms: [1000, 120000], acquisition_deadline_ms: [2000, 300000],
    audio_download_deadline_ms: [10000, 3600000], circuit_cooldown_ms: [1000, 86400000],
    analysis_chunk_chars: [1000, 100000], analysis_page_chars: [1000, 250000],
};
export function parseSettings(input: unknown): Settings {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new YouTubeError('INVALID_INPUT');
    const raw = input as Record<string, unknown>;
    if (Object.keys(raw).some(k => !(k in DEFAULT_SETTINGS)))
        throw new YouTubeError('INVALID_INPUT');
    const s = { ...DEFAULT_SETTINGS, ...raw } as Settings;
    for (const key of ['enabled', 'audio_fallback'] as const)
        if (typeof s[key] !== 'boolean')
            throw new YouTubeError('INVALID_INPUT');
    for (const key of ['chat_delay_seconds', 'background_delay_seconds'] as const) {
        const value = s[key];
        if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isSafeInteger) ||
            value[0] < 1 || value[1] > 86400 || value[0] >= value[1])
            throw new YouTubeError('INVALID_INPUT', { field: key });
        s[key] = [...value];
    }
    for (const [key, [min, max]] of Object.entries(numericBounds)) {
        const v = (s as unknown as Record<string, unknown>)[key];
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)
            throw new YouTubeError('INVALID_INPUT', { field: key });
    }
    if (s.acquisition_deadline_ms < s.network_timeout_ms)
        throw new YouTubeError('INVALID_INPUT', { field: 'acquisition_deadline_ms' });
    if (s.source_cache_max_age_seconds !== null && (!Number.isSafeInteger(s.source_cache_max_age_seconds) || s.source_cache_max_age_seconds < 1))
        throw new YouTubeError('INVALID_INPUT');
    if (!Array.isArray(s.language_preferences) || s.language_preferences.some(v => typeof v !== 'string' || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(v)))
        throw new YouTubeError('INVALID_INPUT');
    if (!Array.isArray(s.analysis_outputs) || !s.analysis_outputs.length || s.analysis_outputs.some(v => !OUTPUTS.includes(v)))
        throw new YouTubeError('INVALID_INPUT');
    s.language_preferences = [...new Set(s.language_preferences)];
    s.analysis_outputs = [...new Set(s.analysis_outputs)];
    return s;
}
export function interactive(ingress: Ingress): boolean { return ingress === 'chat' || ingress === 'work'; }
export function randomMilliseconds(window: [
    number,
    number
], random = Math.random): number {
    const r = random();
    if (!Number.isFinite(r) || r < 0 || r >= 1)
        throw new YouTubeError('INVALID_INPUT');
    return window[0] * 1000 + Math.floor(r * ((window[1] - window[0]) * 1000 + 1));
}
