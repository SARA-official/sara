/** Tenant AI runtime transport policy, not a model/token/answer-length setting. */
export const DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES = 32 * 1024 * 1024
export const MIN_MAIN_MODEL_RESPONSE_MAX_BYTES = 1024 * 1024
export const MAX_MAIN_MODEL_RESPONSE_MAX_BYTES = 256 * 1024 * 1024
export const MAIN_MODEL_RESPONSE_LIMIT_NOTICE = 'Die Antwort hat die eingestellte Datenmenge erreicht und ist unvollständig. Bereits sichtbarer Text bleibt erhalten. Die Grenze lässt sich unter Einstellungen → KI bei „Antwortdaten-Grenze“ erhöhen. Es wurde keine zweite Modellantwort angefordert.'

export function mainModelResponseMaxBytes(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES
  if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
      value < MIN_MAIN_MODEL_RESPONSE_MAX_BYTES || value > MAX_MAIN_MODEL_RESPONSE_MAX_BYTES) {
    throw new Error('Die Antwortdaten-Grenze unter Einstellungen → KI muss zwischen 1 und 256 MiB liegen.')
  }
  return value
}

export function mainModelResponseLimitNotice(language: string): string {
  return language.toLowerCase().startsWith('de') ? MAIN_MODEL_RESPONSE_LIMIT_NOTICE
    : 'The response reached the configured data limit and is incomplete. Visible text is retained. You can raise the response data limit in Settings → AI. No second model response was requested.'
}
