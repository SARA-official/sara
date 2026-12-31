import { YouTubeError } from './errors';
const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
export function videoId(input: string): string {
    const raw = input.trim();
    if (ID.test(raw))
        return raw;
    let url: URL;
    try {
        url = new URL(raw);
    }
    catch {
        throw new YouTubeError('INVALID_VIDEO_URL');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) {
        throw new YouTubeError('INVALID_VIDEO_URL');
    }
    const parts = url.pathname.split('/').filter(Boolean);
    let id: string | null = null;
    if (url.hostname === 'youtu.be' || url.hostname === 'www.youtu.be') {
        if (parts.length === 1)
            id = parts[0]!;
    }
    else if (HOSTS.has(url.hostname)) {
        if (url.pathname === '/watch' && url.searchParams.getAll('v').length === 1)
            id = url.searchParams.get('v');
        else if (parts.length === 2 && ['shorts', 'embed', 'live'].includes(parts[0]!))
            id = parts[1]!;
    }
    else if (['youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(url.hostname) && parts.length === 2 && parts[0] === 'embed') {
        id = parts[1]!;
    }
    if (!id || !ID.test(id))
        throw new YouTubeError('INVALID_VIDEO_URL');
    return id;
}
export function canonicalVideoUrl(id: string): string {
    if (!ID.test(id))
        throw new YouTubeError('INVALID_VIDEO_URL');
    return `https://www.youtube.com/watch?v=${id}`;
}
export function timestampUrl(id: string, startMs: number | null): string {
    const url = canonicalVideoUrl(id);
    return startMs === null ? url : `${url}&t=${Math.floor(Math.max(0, startMs) / 1000)}s`;
}
export function captionUrl(input: string): URL {
    let url: URL;
    try {
        url = new URL(input);
    }
    catch {
        throw new YouTubeError('PLAYER_RESPONSE_INVALID');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !['www.youtube.com', 'youtube.com'].includes(url.hostname) || url.pathname !== '/api/timedtext') {
        throw new YouTubeError('PLAYER_RESPONSE_INVALID');
    }
    if (url.searchParams.get('exp') === 'xpe')
        throw new YouTubeError('PO_TOKEN_REQUIRED');
    if (url.searchParams.has('tlang'))
        throw new YouTubeError('PLAYER_RESPONSE_INVALID');
    // JSON3 is a source subtitle format. No translation or language substitution is requested.
    url.searchParams.set('fmt', 'json3');
    return url;
}
export function normalizeVideoList(inputs: string[]): string[] {
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.some(v => typeof v !== 'string')) {
        throw new YouTubeError('INVALID_INPUT');
    }
    return [...new Set(inputs.map(videoId))];
}
