export type YouTubeErrorCode = 'INVALID_INPUT' | 'INVALID_VIDEO_URL' | 'NO_CAPTIONS' | 'PLAYER_RESPONSE_INVALID' | 'CAPTIONS_INVALID' | 'CAPTIONS_EMPTY' | 'SOURCE_BLOCKED' | 'RATE_LIMITED' | 'ACCESS_REQUIRED' | 'VIDEO_UNAVAILABLE' | 'LIVE_VIDEO_UNSUPPORTED' | 'PO_TOKEN_REQUIRED' | 'NETWORK_FAILED' | 'NETWORK_TIMEOUT' | 'UNSAFE_REDIRECT' | 'BODY_LIMIT_EXCEEDED' | 'EGRESS_BUSY' | 'EGRESS_UNAVAILABLE' | 'EGRESS_LEASE_LOST' | 'DISABLED' | 'NOT_FOUND' | 'SOURCE_NOT_ACCESSIBLE' | 'CANCELLED' | 'AUDIO_FALLBACK_DISABLED' | 'AUDIO_DOWNLOADER_MISSING' | 'AUDIO_DOWNLOAD_FAILED' | 'MODEL_OUTPUT_INVALID' | 'MODEL_OUTPUT_INCOMPLETE' | 'EVIDENCE_INVALID' | 'IDEMPOTENCY_CONFLICT' | 'SETTINGS_CONFLICT' | 'INPUT_BUDGET_EXCEEDED';
const MESSAGES: Record<YouTubeErrorCode, string> = {
    INVALID_INPUT: 'Die Anfrage ist ungültig.',
    INVALID_VIDEO_URL: 'Keine unterstützte YouTube-Video-URL oder Video-ID.',
    NO_CAPTIONS: 'YouTube meldet keine Untertitel für dieses zugängliche Video.',
    PLAYER_RESPONSE_INVALID: 'Die YouTube-Antwort enthält keinen auswertbaren Player-Vertrag.',
    CAPTIONS_INVALID: 'Die Untertitel konnten nicht verlustfrei gelesen werden.',
    CAPTIONS_EMPTY: 'Der ausgewählte Untertitel-Track ist leer.',
    SOURCE_BLOCKED: 'YouTube blockiert den Zugriff. Weitere Abrufe wurden pausiert.',
    RATE_LIMITED: 'YouTube begrenzt die Abrufe. Der Serializer wartet auf den freigegebenen Zeitpunkt.',
    ACCESS_REQUIRED: 'Das Video erfordert zusätzliche Zugriffsrechte. Kein automatischer Umgehungsversuch.',
    VIDEO_UNAVAILABLE: 'Das Video ist nicht verfügbar.',
    LIVE_VIDEO_UNSUPPORTED: 'Ein laufender Livestream ist keine abgeschlossene Transkriptquelle.',
    PO_TOKEN_REQUIRED: 'Der Caption-Track verlangt einen nicht verfügbaren Zugriffsnachweis.',
    NETWORK_FAILED: 'Der YouTube-Netzwerkabruf ist fehlgeschlagen.',
    NETWORK_TIMEOUT: 'Der YouTube-Netzwerkabruf hat sein Zeitbudget überschritten.',
    UNSAFE_REDIRECT: 'Eine nicht freigegebene Weiterleitung wurde gestoppt.',
    BODY_LIMIT_EXCEEDED: 'Die Quelle überschreitet die konfigurierte Größenbegrenzung. Sie wurde nicht gekürzt.',
    EGRESS_BUSY: 'Der YouTube-Serializer verarbeitet einen anderen Abruf.',
    EGRESS_UNAVAILABLE: 'Der gemeinsame YouTube-Serializer ist nicht erreichbar; kein Netzwerkabruf.',
    EGRESS_LEASE_LOST: 'Die exklusive Ausführungsberechtigung wurde verloren. Der Abruf wurde abgebrochen.',
    DISABLED: 'YouTube-Import ist für diesen Workspace nicht freigegeben.',
    NOT_FOUND: 'Die angeforderte Ressource ist nicht verfügbar.',
    SOURCE_NOT_ACCESSIBLE: 'Die Quelle wurde gelöscht oder für KI-Nutzung gesperrt.',
    CANCELLED: 'Der Auftrag wurde abgebrochen.',
    AUDIO_FALLBACK_DISABLED: 'Keine Captions vorhanden; Audio-Fallback ist nicht freigegeben.',
    AUDIO_DOWNLOADER_MISSING: 'Der konfigurierte Audio-Downloader ist nicht installiert.',
    AUDIO_DOWNLOAD_FAILED: 'Das Audio konnte nicht vollständig importiert werden.',
    MODEL_OUTPUT_INVALID: 'Die Analyse entspricht nicht dem vereinbarten Ausgabeformat.',
    MODEL_OUTPUT_INCOMPLETE: 'Das Modell hat die Ausgabe nicht vollständig beendet.',
    EVIDENCE_INVALID: 'Eine Quellenreferenz der Analyse ist nicht durch die gespeicherte Quelle gedeckt.',
    IDEMPOTENCY_CONFLICT: 'Dieser Wiederholungsschlüssel gehört zu einer anderen Anfrage.',
    SETTINGS_CONFLICT: 'Die Einstellungen wurden zwischenzeitlich geändert. Bitte neu laden.',
    INPUT_BUDGET_EXCEEDED: 'Der nächste Verarbeitungsschritt überschreitet das konfigurierte Eingabebudget.',
};
export class YouTubeError extends Error {
    constructor(readonly code: YouTubeErrorCode, readonly details: Record<string, unknown> = {}, readonly retryAfterMs: number | null = null) {
        super(MESSAGES[code]);
        this.name = 'YouTubeError';
    }
}
export function safeError(error: unknown): {
    code: string;
    message: string;
    acquisition_stage?: 'player_http' | 'timedtext_http' | 'player_playability';
    http_status?: 403;
    player_status?: 'LOGIN_REQUIRED' | 'UNPLAYABLE' | 'ERROR' | 'AGE_CHECK_REQUIRED' | 'CONTENT_CHECK_REQUIRED';
    block_reason?: 'bot_check' | 'captcha' | 'unusual_traffic';
} {
    if (error instanceof YouTubeError) {
        const safe = { code: error.code, message: error.message };
        // Fixed classifications only: never forward provider reasons or arbitrary details.
        if (error.code === 'SOURCE_BLOCKED') {
            const stage = error.details.acquisition_stage;
            if ((stage === 'player_http' || stage === 'timedtext_http') && error.details.http_status === 403)
                return { ...safe, acquisition_stage: stage, http_status: 403 };
            if (stage === 'player_playability') {
                const status = error.details.player_status;
                const reason = error.details.block_reason;
                return { ...safe, acquisition_stage: stage,
                    ...((status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE' || status === 'ERROR' ||
                        status === 'AGE_CHECK_REQUIRED' || status === 'CONTENT_CHECK_REQUIRED') ? { player_status: status } : {}),
                    ...((reason === 'bot_check' || reason === 'captcha' || reason === 'unusual_traffic') ? { block_reason: reason } : {}),
                };
            }
        }
        return safe;
    }
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        return { code: 'CANCELLED', message: MESSAGES.CANCELLED };
    }
    // Never copy upstream URLs, signed queries, cookies, credentials, or transcript text to logs/UI.
    return { code: 'EXECUTION_FAILED', message: 'Der Verarbeitungsschritt ist fehlgeschlagen; Details im geschützten Runtime-Trace.' };
}
export function retryAfter(value: string | null, nowMs = Date.now()): number | null {
    if (value === null || !value.trim())
        return null;
    const v = value.trim();
    if (/^\d+$/.test(v)) {
        const ms = Number(v) * 1000;
        return Number.isSafeInteger(ms) ? ms : null;
    }
    const when = Date.parse(v);
    return Number.isFinite(when) ? Math.max(0, when - nowMs) : null;
}
export function assertActive(signal: AbortSignal): void {
    if (signal.aborted)
        throw new YouTubeError('CANCELLED');
}
