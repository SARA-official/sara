import type { BatchRequest, Ingress, Settings } from './contracts';
import { OUTPUTS } from './settings';
import { videoId } from './url';
import { YouTubeError } from './errors';
export function parseBatchRequest(raw: unknown, settings: Settings, trustedIngress?: Ingress): BatchRequest {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new YouTubeError('INVALID_INPUT');
    const r = raw as Record<string, unknown>;
    const allowed = ['urls', 'ingress', 'question', 'outputs', 'language_preferences', 'create_document', 'document_formats', 'refresh'];
    if (Object.keys(r).some(k => !allowed.includes(k)) || !Array.isArray(r.urls) || r.urls.length === 0 || r.urls.some(x => typeof x !== 'string'))
        throw new YouTubeError('INVALID_INPUT');
    const ingress = trustedIngress ?? r.ingress ?? 'work';
    if (!['chat', 'work', 'task', 'chore'].includes(String(ingress)))
        throw new YouTubeError('INVALID_INPUT');
    const question = r.question ?? 'Fasse das Video auf Deutsch zusammen und extrahiere die angeforderten Ergebnisse mit Quellenbezug.';
    if (typeof question !== 'string' || question.length > 16000)
        throw new YouTubeError('INVALID_INPUT');
    const outputs = r.outputs ?? settings.analysis_outputs;
    if (!Array.isArray(outputs) || outputs.some(x => !OUTPUTS.includes(x)))
        throw new YouTubeError('INVALID_INPUT');
    const languages = r.language_preferences ?? settings.language_preferences;
    if (!Array.isArray(languages) || languages.some(v => typeof v !== 'string' || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(v)))
        throw new YouTubeError('INVALID_INPUT');
    for (const key of ['create_document', 'refresh'])
        if (r[key] !== undefined && typeof r[key] !== 'boolean')
            throw new YouTubeError('INVALID_INPUT');
    const formats = r.document_formats ?? ['pdf', 'docx'];
    if (!Array.isArray(formats) || formats.some(f => f !== 'pdf' && f !== 'docx'))
        throw new YouTubeError('INVALID_INPUT');
    return { urls: [...new Set((r.urls as string[]).map(videoId))], ingress: ingress as Ingress, question,
        outputs: [...new Set(outputs)], language_preferences: [...new Set(languages)],
        create_document: r.create_document === true, document_formats: [...new Set(formats)], refresh: r.refresh === true };
}
