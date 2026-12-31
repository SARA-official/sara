import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Segment } from '../contracts';
import { YouTubeError } from '../errors';
/** Preserve text/span ordering; reject DTD/entity declarations and malformed XML. */
export function parseCaptionXml(xml: string): Omit<Segment, 'id' | 'index'>[] {
    if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true)
        throw new YouTubeError('CAPTIONS_INVALID');
    const nodes = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@',
        trimValues: false, parseTagValue: false, parseAttributeValue: false, processEntities: true }).parse(xml);
    const text = (value: unknown): string => {
        if (Array.isArray(value))
            return value.map(text).join('');
        if (!value || typeof value !== 'object')
            return '';
        return Object.entries(value).filter(([k]) => k !== ':@' && !k.startsWith('?') && !k.startsWith('#comment'))
            .map(([k, v]) => k === '#text' ? String(v) : k === 'br' ? '\n' : text(v)).join('');
    };
    const cues: Omit<Segment, 'id' | 'index'>[] = [];
    const walk = (list: unknown) => {
        if (!Array.isArray(list))
            throw new YouTubeError('CAPTIONS_INVALID');
        for (const node of list) {
            if (!node || typeof node !== 'object')
                throw new YouTubeError('CAPTIONS_INVALID');
            for (const [key, children] of Object.entries(node)) {
                if (key === 'text' || key === 'p') {
                    const attrs = (node as Record<string, any>)[':@'] ?? {};
                    const legacy = key === 'text', rawStart = attrs[legacy ? '@start' : '@t'];
                    if (rawStart === undefined)
                        throw new YouTubeError('CAPTIONS_INVALID');
                    const start = Number(rawStart) * (legacy ? 1000 : 1), rawDuration = attrs[legacy ? '@dur' : '@d'];
                    const duration = rawDuration === undefined ? null : Number(rawDuration) * (legacy ? 1000 : 1);
                    if (!Number.isFinite(start) || start < 0 || (duration !== null && (!Number.isFinite(duration) || duration < 0)))
                        throw new YouTubeError('CAPTIONS_INVALID');
                    const content = text(children);
                    if (content.length)
                        cues.push({ start_ms: Math.round(start), duration_ms: duration === null ? null : Math.round(duration), text: content, timing: 'caption' });
                }
                else if (['transcript', 'timedtext', 'body'].includes(key))
                    walk(children);
            }
        }
    };
    walk(nodes);
    if (!cues.length)
        throw new YouTubeError('CAPTIONS_EMPTY');
    return cues;
}
