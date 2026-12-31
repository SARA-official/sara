import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Scope, SourceRevision } from './contracts';
import { YouTubeError } from './errors';
interface Cursor {
    v: 1;
    binding: string;
    offset: number;
}
export class CursorCodec {
    constructor(private readonly secret: string) { if (Buffer.byteLength(secret) < 32)
        throw new YouTubeError('EGRESS_UNAVAILABLE'); }
    binding(scope: Scope, kind: string, id: string, version: string) { return createHmac('sha256', this.secret).update(JSON.stringify([scope.tenantId, scope.userId, kind, id, version])).digest('hex'); }
    encode(binding: string, offset: number): string {
        const body = Buffer.from(JSON.stringify({ v: 1, binding, offset })).toString('base64url');
        return `${body}.${createHmac('sha256', this.secret).update(body).digest('base64url')}`;
    }
    decode(token: string | undefined, binding: string): number {
        if (token === undefined)
            return 0;
        if (token.length > 2048)
            throw new YouTubeError('INVALID_INPUT');
        const parts = token.split('.');
        if (parts.length !== 2)
            throw new YouTubeError('INVALID_INPUT');
        const expected = createHmac('sha256', this.secret).update(parts[0]!).digest();
        const actual = Buffer.from(parts[1]!, 'base64url');
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
            throw new YouTubeError('INVALID_INPUT');
        let cursor: Cursor;
        try {
            cursor = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString());
        }
        catch {
            throw new YouTubeError('INVALID_INPUT');
        }
        if (cursor.v !== 1 || cursor.binding !== binding || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0)
            throw new YouTubeError('INVALID_INPUT');
        return cursor.offset;
    }
}
export function textPage(text: string, offset: number, maxChars: number): {
    text: string;
    from_char: number;
    to_char: number;
    total_chars: number;
    has_more: boolean;
} {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || !Number.isSafeInteger(maxChars) || maxChars < 2)
        throw new YouTubeError('INVALID_INPUT');
    if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? '') && /[\uD800-\uDBFF]/.test(text[offset - 1]!))
        throw new YouTubeError('INVALID_INPUT');
    let end = Math.min(text.length, offset + maxChars);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!))
        end--;
    return { text: text.slice(offset, end), from_char: offset, to_char: end, total_chars: text.length, has_more: end < text.length };
}
export function sourcePage(source: SourceRevision, offset: number, maxChars: number) {
    const text = source.segments.map(s => s.text).join('');
    const page = textPage(text, offset, maxChars);
    let at = 0;
    const segments = source.segments.flatMap(segment => {
        const start = at;
        at += segment.text.length;
        const from = Math.max(start, page.from_char), to = Math.min(at, page.to_char);
        if (to <= from)
            return [];
        return [{ ...segment, text: segment.text.slice(from - start, to - start), from_char: from - start, to_char: to - start, total_segment_chars: segment.text.length }];
    });
    return { schema: 'sara.youtube.source-page.v1', source_revision_id: source.id, video_id: source.video_id, kind: source.kind,
        language: source.language, original_language_verified: source.original_language_verified,
        source_url: source.url, segments, acquisition_complete: source.acquisition_complete,
        response_complete: !page.has_more && offset === 0, has_more: page.has_more, from_char: page.from_char, to_char: page.to_char,
        total_chars: page.total_chars, returned_chars: page.to_char - page.from_char, gaps: source.gaps, limitations: source.limitations,
        text_asset_ref: `asset_version:${source.text_asset_version_id}` };
}
/** Model transport limit is measured in bytes including cue metadata, not just text characters. */
export function boundedSourcePage(source: SourceRevision, offset: number, maxChars: number, maxBytes = 48 * 1024) {
    let low = 2, high = Math.max(2, maxChars), best: ReturnType<typeof sourcePage> | null = null;
    while (low <= high) {
        const mid = Math.floor((low + high) / 2), page = sourcePage(source, offset, mid);
        if (Buffer.byteLength(JSON.stringify(page), 'utf8') <= maxBytes) {
            best = page;
            low = mid + 1;
        }
        else
            high = mid - 1;
    }
    if (!best)
        throw new YouTubeError('BODY_LIMIT_EXCEEDED', { kind: 'source_page_metadata', max_bytes: maxBytes });
    return best;
}
export function boundedTextPage(text: string, offset: number, maxChars: number, maxBytes = 48 * 1024) {
    let low = 2, high = Math.max(2, maxChars), best: ReturnType<typeof textPage> | null = null;
    while (low <= high) {
        const mid = Math.floor((low + high) / 2), page = textPage(text, offset, mid);
        if (Buffer.byteLength(JSON.stringify(page), 'utf8') <= maxBytes) {
            best = page;
            low = mid + 1;
        }
        else
            high = mid - 1;
    }
    if (!best)
        throw new YouTubeError('BODY_LIMIT_EXCEEDED', { kind: 'result_page_metadata', max_bytes: maxBytes });
    return best;
}
