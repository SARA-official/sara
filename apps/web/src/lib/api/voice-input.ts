import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Client for the voice-input capability: one stored recording in, its transcript out.
 *
 * The model is the workspace setting chosen in Settings > AI > "Voice input". Callers pass an
 * asset id and nothing else — no model id, no audio bytes, no tenant or user.
 */

export type VoiceInputErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'ASSET_NOT_FOUND'
  | 'ASSET_NOT_READY'
  | 'ASSET_AI_USAGE_DISABLED'
  | 'ASSET_PROCESSING_NOT_AUTHORIZED'
  | 'VOICE_INPUT_MODEL_NOT_CONFIGURED'
  | 'VOICE_INPUT_PROVIDER_KEY_MISSING'
  | 'UNSUPPORTED_AUDIO_TYPE'
  | 'AI_BUDGET_EXCEEDED'
  /** HTTP 503: the provider stayed overloaded through Core's bounded retries. Safe to offer "try again". */
  | 'VOICE_PROVIDER_BUSY'
  /** HTTP 409: the stored provider key cannot be served (quota used up, billing, key rejected). */
  | 'VOICE_PROVIDER_KEY_ISSUE'
  | 'VOICE_INPUT_PROVIDER_ERROR'
  | 'VOICE_INPUT_TRANSCRIPT_INCOMPLETE'
  | 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED'
  | 'VOICE_INPUT_MODEL_NOT_APPROVED'
  | 'VOICE_INPUT_FALLBACK_SAME_AS_PRIMARY'
  | 'INTERNAL_SERVER_ERROR'

export interface VoiceInputStatus {
  ready: boolean
  code: 'VOICE_INPUT_MODEL_NOT_CONFIGURED' | 'VOICE_INPUT_PROVIDER_KEY_MISSING' | null
  model: string | null
  provider: string | null
  credential_configured: boolean
  /** Alternative model a recording goes to when `model` does not deliver; `null` = none. */
  fallback_model?: string | null
  fallback_is_default?: boolean
  /** Compare mode: every recording goes to each of these models. Empty/absent = off. */
  compare_models?: string[]
  /** Last known provider state per model in use; absent on an older Core. */
  provider_states?: VoiceInputProviderState[]
}

export interface VoiceInputProviderState {
  model: string
  provider: string
  last_status: 'ok' | 'failed'
  last_at: string | null
  http_status: number | null
  reason: string | null
  available_again_at: string | null
  quota_limit: number | null
  quota_free_tier: boolean | null
}

/** One model's result in compare mode. */
export interface VoiceInputTranscriptVariant {
  model: string
  provider: string
  status: 'ok' | 'failed'
  text: string | null
  language: string | null
  latency_ms: number | null
  tokens: {
    input: number | null
    audio_input: number | null
    output: number | null
    total: number | null
  } | null
  provider_attempts: number | null
  created_at: string
  failure: {
    code: string
    reason: string | null
    provider_status: number | null
    provider_error_status: string | null
    provider_message: string | null
    attempts: number | null
  } | null
}

/** Why the selected model did not deliver, next to a transcript the fallback model produced. */
export interface VoiceInputPrimaryFailure {
  model: string
  code: VoiceInputErrorCode
  reason: string | null
  provider_status: number | null
  /** Provider's symbolic status, e.g. `RESOURCE_EXHAUSTED`. */
  provider_error_status?: string | null
  /** Provider's own sanitised words; tells a per-minute rate limit from an exhausted quota. */
  provider_message?: string | null
  attempts: number | null
  /** Quota facts, only where the provider stated them. */
  quota_metric?: string | null
  quota_limit?: number | null
  quota_free_tier?: boolean | null
  retry_after_ms?: number | null
  /** ISO time from which the provider expects to serve the key again. */
  available_again_at?: string | null
}

export interface VoiceInputTranscription {
  asset_id: string
  /** The exact immutable asset version whose bytes were transcribed. */
  asset_version_id: string
  request_id: string | null
  /** ISO time at which the provider call was started. */
  started_at: string
  /** Complete transcript. An empty string means the recording contained no speech. */
  text: string
  language: string | null
  provider: string
  /** The model that produced `text` (same as `model_used`). */
  model: string
  model_used?: string
  /** The model selected in Settings > AI > Voice input. */
  selected_model?: string
  /** True when the selected model did not deliver and the fallback model produced `text`. */
  fallback_used?: boolean
  primary_failure?: VoiceInputPrimaryFailure | null
  /** True when compare mode ran; `transcripts` then has one entry per compared model. */
  compare_used?: boolean
  transcripts?: VoiceInputTranscriptVariant[]
  audio: { mime: string; size_bytes: number; duration_ms: number | null }
  usage: {
    input_tokens: number | null
    audio_input_tokens: number | null
    output_tokens: number | null
    total_tokens: number | null
  } | null
  cost: null
  /** Physical provider calls Core made for this request (absent on an older Core). */
  provider_attempts?: number
  /** Set when Core stored the transcript on the Work capture; `null` when nothing was stored. */
  persisted: { coverage: string | null; empty: boolean | null } | null
}

export class VoiceInputError extends Error {
  constructor(
    readonly code: VoiceInputErrorCode,
    message: string,
    readonly status: number,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'VoiceInputError'
  }
}

async function toVoiceInputError(response: Response): Promise<VoiceInputError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; details?: Record<string, unknown> }
  } | null
  const error = body?.error
  return new VoiceInputError(
    (error?.code as VoiceInputErrorCode | undefined) ??
      (response.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL_SERVER_ERROR'),
    error?.message || `Voice input failed with status ${response.status}.`,
    response.status,
    error?.details
  )
}

/** Whether the workspace can transcribe right now. Contains no credential material. */
export async function getVoiceInputStatus(signal?: AbortSignal): Promise<VoiceInputStatus> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/status`, {
    headers: await getAuthHeaders(),
    signal,
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { status: VoiceInputStatus }).status
}

/**
 * Transcribes one stored recording owned by the signed-in user. Synchronous: the promise resolves
 * with the full transcript or rejects with a {@link VoiceInputError}. Each call is a paid provider
 * request, so callers should not retry automatically. Core already retries a briefly overloaded
 * provider inside the request; `VOICE_PROVIDER_BUSY` means that was not enough.
 */
export async function transcribeCaptureAudio(
  assetId: string,
  signal?: AbortSignal
): Promise<VoiceInputTranscription> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/transcriptions`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ asset_id: assetId }),
    signal,
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { transcription: VoiceInputTranscription }).transcription
}

export interface VoiceInputSettings {
  voice_input_model: string | null
  /** Effective alternative model, the product default included. `null` = no fallback. */
  voice_input_fallback_model?: string | null
  /** True when nobody chose the fallback and the product default applies. */
  voice_input_fallback_model_is_default?: boolean
  /** Compare mode list; empty/absent = off. */
  voice_input_compare_models?: string[]
}

/** The workspace's voice-input model choice (Settings > AI). Not needed to transcribe. */
export async function getVoiceInputSettings(signal?: AbortSignal): Promise<VoiceInputSettings> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/settings`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { settings: VoiceInputSettings }).settings
}

/** Settings surface only. `null` turns voice input off. */
export async function updateVoiceInputModel(model: string | null): Promise<VoiceInputSettings> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ voice_input_model: model }),
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { settings: VoiceInputSettings }).settings
}

/** Settings surface only. `null` switches the fallback off (the default no longer applies). */
export async function updateVoiceInputFallbackModel(
  model: string | null
): Promise<VoiceInputSettings> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ voice_input_fallback_model: model }),
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { settings: VoiceInputSettings }).settings
}

/** Settings surface only. An empty list switches compare mode off. */
export async function updateVoiceInputCompareModels(models: string[]): Promise<VoiceInputSettings> {
  const response = await fetch(`${getApiBaseUrl()}/api/voice-input/settings`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({ voice_input_compare_models: models }),
  })
  if (!response.ok) throw await toVoiceInputError(response)
  return ((await response.json()) as { settings: VoiceInputSettings }).settings
}

function voiceInputClock(iso: string, locale: 'de' | 'en', timeZone?: string): string | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale === 'de' ? 'de-AT' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(date)
  } catch {
    return null
  }
}

/**
 * The plain sentence for a voice-input failure, by its closed `reason`. Returns `null` for a
 * reason it does not know, so the caller shows its generic text instead of a guess. Only facts
 * the provider stated are used: a limit or a time it did not give is left out.
 *
 * `fallbackModelLabel` set = the transcript came from the fallback model (the person is still
 * told why the selected model did not write it); `null` = nothing was transcribed.
 */
export function describeVoiceInputFailure(input: {
  locale: 'de' | 'en'
  reason: string | null | undefined
  providerLabel: string
  modelLabel: string
  quotaLimit?: number | null
  freeTier?: boolean | null
  availableAgainAt?: string | null
  fallbackModelLabel?: string | null
  timeZone?: string
}): string | null {
  const de = input.locale === 'de'
  const { providerLabel: provider, modelLabel: model } = input
  const limitParts = [
    typeof input.quotaLimit === 'number'
      ? de
        ? `Limit ${input.quotaLimit}`
        : `limit ${input.quotaLimit}`
      : null,
    input.freeTier ? (de ? 'kostenloser Tarif' : 'free tier') : null,
  ].filter(Boolean)
  const limit = limitParts.length ? ` (${limitParts.join(', ')})` : ''
  const time = input.availableAgainAt
    ? voiceInputClock(input.availableAgainAt, input.locale, input.timeZone)
    : null
  const again = time
    ? de
      ? ` Wieder verfügbar ab ${time}.`
      : ` Available again from ${time}.`
    : ''
  const tail = input.fallbackModelLabel
    ? de
      ? ` Transkript kam vom Ausweichmodell ${input.fallbackModelLabel}.`
      : ` The transcript came from the fallback model ${input.fallbackModelLabel}.`
    : de
      ? ' Aufnahme bleibt gespeichert.'
      : ' The recording stays saved.'
  switch (input.reason) {
    case 'PROVIDER_QUOTA_EXHAUSTED':
      return de
        ? `${provider}-Kontingent für ${model} erschöpft${limit}.${again}${tail}`
        : `${provider} quota for ${model} is used up${limit}.${again}${tail}`
    case 'PROVIDER_RATE_LIMITED':
      return de
        ? `${provider} drosselt gerade die Anfragen für ${model}${limit}.${again}${tail}`
        : `${provider} is limiting requests for ${model} right now${limit}.${again}${tail}`
    case 'PROVIDER_BILLING_REQUIRED':
      return de
        ? `${provider} verlangt eine eingerichtete Abrechnung, bevor ${model} genutzt werden kann.${tail}`
        : `${provider} requires billing to be set up before ${model} can be used.${tail}`
    case 'PROVIDER_CREDENTIAL_INVALID':
      return de
        ? `${provider} hat den hinterlegten Schlüssel für ${model} abgelehnt.${tail}`
        : `${provider} rejected the stored key for ${model}.${tail}`
    case 'PROVIDER_BUSY':
      return de
        ? `${model} ist beim Anbieter gerade überlastet.${tail}`
        : `${model} is overloaded at the provider right now.${tail}`
    case 'PROVIDER_SERVER_ERROR':
    case 'PROVIDER_TIMEOUT':
      return de
        ? `${model} hat beim Anbieter nicht geantwortet.${tail}`
        : `${model} did not answer at the provider.${tail}`
    default:
      return null
  }
}
