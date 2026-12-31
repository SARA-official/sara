import { redactProviderErrorMessage } from '../../ai-runtime/usage/providerErrorMessage'
import { classifyProviderFailure } from '../../ai-runtime/usage/providerKeyIssue'
import type { Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import { getSupabaseServiceClient } from '../../lib/auth'
import {
  VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES,
  getVoiceInputModelCapability,
  resolveVoiceInputCompareModels,
  resolveVoiceInputFallbackModel,
  storedVoiceInputFallbackModel,
  type VoiceInputModelCapability,
} from '../../ai-runtime/capabilities/voiceInputModelRegistry'
import { AIBudgetExceededError } from '../../ai-runtime/usage/budget'
import {
  classifyProviderKeyIssue,
  type ProviderKeyIssue,
} from '../../ai-runtime/usage/providerKeyIssue'
import {
  AccountedProviderCallError,
  ProviderAttemptAccounting,
  type AccountedProviderExecution,
} from '../../ai-runtime/usage/ProviderAttemptAccounting'
import type { ProviderEndpointPolicy } from '../providerEgress'
import { ProviderEgressError, providerFetch, type ProviderFetchOptions } from '../providerEgress'
import { assetService } from '../AssetService'
import { providerEgressPolicyService } from '../ProviderEgressPolicyService'
import { tenantApiKeyService } from '../TenantApiKeyService'
import { TenantEffectiveAISettingsResolver } from '../TenantEffectiveAISettingsResolver'
import { tenantSettingsService } from '../TenantSettingsService'

/**
 * # Voice input: one stored recording in, its transcript out
 *
 * The single server capability behind Settings > AI > "Voice input". A caller hands over an asset
 * id; the tenant and user come from the authenticated request, never from the caller's payload.
 *
 * What this deliberately does not do:
 * - choose a model. The model is `ai_runtime.voice_input_model`; nothing selected means
 *   `VOICE_INPUT_MODEL_NOT_CONFIGURED`, never a borrowed chat model.
 * - store a transcript itself. Besides the usage-accounting row, the only write is the Work
 *   capture transcript seam of `AssetService` (see `persistCaptureTranscript`), which owns that
 *   storage and its checks.
 * - cap anything. There is no length, token or daily limit in this file; a provider that stops
 *   early is reported as `VOICE_INPUT_TRANSCRIPT_INCOMPLETE` instead of returning a cut transcript.
 * - run without a user. The recording is owner-private, so the lookup requires the caller to be
 *   the asset's owner and must run inside the request's database tenant/user context.
 */

export type VoiceInputErrorCode =
  | 'ASSET_NOT_FOUND'
  | 'ASSET_NOT_READY'
  | 'ASSET_AI_USAGE_DISABLED'
  | 'ASSET_PROCESSING_NOT_AUTHORIZED'
  | 'VOICE_INPUT_MODEL_NOT_CONFIGURED'
  | 'VOICE_INPUT_PROVIDER_KEY_MISSING'
  | 'UNSUPPORTED_AUDIO_TYPE'
  | 'AI_BUDGET_EXCEEDED'
  | 'VOICE_PROVIDER_BUSY'
  | 'VOICE_PROVIDER_KEY_ISSUE'
  | 'VOICE_INPUT_PROVIDER_ERROR'
  | 'VOICE_INPUT_TRANSCRIPT_INCOMPLETE'
  | 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED'
  | 'AUDIO_TOOLS_UNAVAILABLE'
  | 'AUDIO_PREPARATION_FAILED'
  | 'VOICE_INPUT_CANCELLED'

const STATUS_BY_CODE: Record<VoiceInputErrorCode, number> = {
  ASSET_NOT_FOUND: 404,
  ASSET_NOT_READY: 409,
  ASSET_AI_USAGE_DISABLED: 409,
  ASSET_PROCESSING_NOT_AUTHORIZED: 409,
  VOICE_INPUT_MODEL_NOT_CONFIGURED: 409,
  VOICE_INPUT_PROVIDER_KEY_MISSING: 409,
  UNSUPPORTED_AUDIO_TYPE: 415,
  AI_BUDGET_EXCEEDED: 429,
  VOICE_PROVIDER_BUSY: 503,
  // The stored key cannot be served: quota used up, billing required or key rejected.
  VOICE_PROVIDER_KEY_ISSUE: 409,
  VOICE_INPUT_PROVIDER_ERROR: 502,
  VOICE_INPUT_TRANSCRIPT_INCOMPLETE: 502,
  VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED: 500,
  // Long recordings: ffmpeg/ffprobe missing on the host, the file could not be decoded or cut,
  // or the caller cancelled between two pieces.
  AUDIO_TOOLS_UNAVAILABLE: 503,
  AUDIO_PREPARATION_FAILED: 422,
  VOICE_INPUT_CANCELLED: 499,
}

export class VoiceInputError extends Error {
  readonly statusCode: number

  constructor(
    readonly code: VoiceInputErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'VoiceInputError'
    this.statusCode = STATUS_BY_CODE[code]
  }
}

export interface VoiceInputContext {
  tenantId: string
  userId: string
  requestId?: string | null
  /** A background job this transcription belongs to; written to the usage rows as `job_id`. */
  jobId?: string | null
}

export interface VoiceInputStatus {
  ready: boolean
  code: 'VOICE_INPUT_MODEL_NOT_CONFIGURED' | 'VOICE_INPUT_PROVIDER_KEY_MISSING' | null
  model: string | null
  provider: string | null
  credential_configured: boolean
  /** The alternative model a recording goes to when `model` does not deliver; `null` = none. */
  fallback_model: string | null
  /** True when `fallback_model` was never chosen and is the product default. */
  fallback_is_default: boolean
  /** Compare mode: every recording goes to each of these models. Empty = off. */
  compare_models: string[]
  /**
   * Last known provider state per model in use (selected, fallback, compared), read from the
   * workspace's persisted provider attempts. Empty when nothing was ever called.
   */
  provider_states: VoiceInputProviderState[]
}

export interface VoiceInputProviderState {
  model: string
  provider: string
  last_status: 'ok' | 'failed'
  last_at: string | null
  http_status: number | null
  /** Key-issue class of the last failure (e.g. `PROVIDER_QUOTA_EXHAUSTED`); `null` = not one. */
  reason: string | null
  /** From the notification raised for that issue; `null` = the provider gave no time. */
  available_again_at: string | null
  quota_limit: number | null
  quota_free_tier: boolean | null
}

/** One model's result in compare mode. Failed variants carry their typed reason, never a text. */
export interface VoiceInputTranscriptVariant {
  model: string
  provider: string
  status: 'ok' | 'failed'
  text: string | null
  language: string | null
  /** Wall time of this model including its own retries. */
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
    quota_limit?: number | null
    quota_free_tier?: boolean | null
    available_again_at?: string | null
  } | null
}

/** Why the selected model did not deliver, kept next to a transcript another model produced. */
export interface VoiceInputPrimaryFailure {
  model: string
  code: VoiceInputErrorCode
  reason: string | null
  provider_status: number | null
  /** The provider's symbolic status, e.g. `RESOURCE_EXHAUSTED`; `null` when it sent none. */
  provider_error_status: string | null
  /** The provider's own words, sanitised and shortened; says e.g. rate limit vs. quota. */
  provider_message: string | null
  attempts: number | null
  /** Quota facts, only where the provider stated them. */
  quota_metric: string | null
  quota_limit: number | null
  quota_free_tier: boolean | null
  retry_after_ms: number | null
  /** ISO time from which the provider expects to serve the key again; `null` = not stated. */
  available_again_at: string | null
}

export interface VoiceInputUsage {
  input_tokens: number | null
  audio_input_tokens: number | null
  output_tokens: number | null
  total_tokens: number | null
}

export interface VoiceInputTranscription {
  asset_id: string
  /** The exact immutable asset version whose bytes were sent to the provider. */
  asset_version_id: string
  /** The request this transcription ran in; also the usage ledger's logical request id. */
  request_id: string | null
  /** ISO time at which the provider call was started. */
  started_at: string
  text: string
  language: string | null
  provider: string
  /** The model that produced `text`. Same as `model_used`; kept for existing readers. */
  model: string
  model_used: string
  /** The model selected in Settings > AI > Voice input. */
  selected_model: string
  /** True when the selected model did not deliver and the fallback model produced `text`. */
  fallback_used: boolean
  /** Set exactly when `fallback_used` is true. */
  primary_failure: VoiceInputPrimaryFailure | null
  /** True when compare mode ran: `transcripts` then holds one entry per compared model. */
  compare_used: boolean
  transcripts: VoiceInputTranscriptVariant[]
  audio: { mime: string; size_bytes: number; duration_ms: number | null }
  usage: VoiceInputUsage | null
  /** Not priced in the response; the usage ledger owns pricing. */
  cost: null
  /** Physical provider calls this request made, across both models. */
  provider_attempts: number
  /**
   * Result of the Work capture transcript seam. `null` when nothing was stored: the asset is not
   * a Work capture, or the running Core does not carry that seam yet.
   */
  persisted: { coverage: string | null; empty: boolean | null } | null
}

/**
 * The Work lane's canonical private transcript writer on `AssetService`. It lands with the Work
 * capture media change, so its presence is detected at call time instead of assumed at import.
 */
type CaptureTranscriptWriter = (input: {
  tenantId: string
  userId: string
  assetId: string
  assetVersionId: string
  text: string
  language: string | null
  provider: string
  model: string
  selectedModel?: string
  fallbackUsed?: boolean
  primaryFailureReason?: string | null
  primaryFailureDetail?: string | null
  variants?: VoiceInputTranscriptVariant[]
  requestId: string | null
  startedAt: Date
}) => Promise<{ coverage?: unknown; empty?: unknown } | null | undefined>

/**
 * Stored mime -> the mime sent to the provider. Codec parameters are dropped before lookup.
 * `video/webm` and `video/mp4` are here because some MediaRecorder builds label an audio-only
 * recording with the container's video type.
 */
const PROVIDER_AUDIO_MIME: Readonly<Record<string, string>> = {
  'audio/webm': 'audio/webm',
  'video/webm': 'audio/webm',
  'audio/ogg': 'audio/ogg',
  'audio/mpeg': 'audio/mp3',
  'audio/mp3': 'audio/mp3',
  'audio/mp4': 'audio/mp4',
  'video/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/flac': 'audio/flac',
  'audio/aiff': 'audio/aiff',
}

const GOOGLE_GENERATE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const PROVIDER_TIMEOUT_MS = 180_000

/**
 * Provider overload is retried inside the request, because the caller cannot do anything better
 * with a 503 than ask again. Bounded twice: at most `PROVIDER_BUSY_MAX_ATTEMPTS` physical calls,
 * and no new call is started later than `PROVIDER_BUSY_RETRY_WINDOW_MS` after the first one began
 * (an overloaded provider was measured to take up to 14 s to say so). Every physical call is its
 * own accounted attempt, so the ledger and the budget boundary see each of them.
 */
const PROVIDER_BUSY_MAX_ATTEMPTS = 3
const PROVIDER_BUSY_BACKOFF_MS: readonly number[] = [1_000, 3_000]
const PROVIDER_BUSY_RETRY_WINDOW_MS = 20_000
/** HTTP 503 (Google `UNAVAILABLE`): try again, nothing is wrong with the request. */
const PROVIDER_BUSY_HTTP_STATUS: ReadonlySet<number> = new Set([503])
/**
 * HTTP 429 is not an overload: the provider is counting this key's calls, so asking again quickly
 * makes it worse. At most one further call, after the provider's own retry hint (`Retry-After` or
 * its `retryDelay`) or, without a hint, after `PROVIDER_RATE_LIMIT_DEFAULT_WAIT_MS`. A hint that
 * does not fit the retry window means no further call at all.
 */
const PROVIDER_RATE_LIMIT_HTTP_STATUS = 429
const PROVIDER_RATE_LIMIT_MAX_ATTEMPTS = 2
const PROVIDER_RATE_LIMIT_DEFAULT_WAIT_MS = 5_000

/**
 * Stable class of a provider failure, sent as `details.reason`. Derived only from what was
 * observed (HTTP status, egress verdict, timer); anything else is not mapped here and surfaces as
 * `INTERNAL_SERVER_ERROR`.
 */
export type VoiceInputProviderFailureReason =
  | 'PROVIDER_BUSY'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_QUOTA_EXHAUSTED'
  | 'PROVIDER_BILLING_REQUIRED'
  | 'PROVIDER_CREDENTIAL_INVALID'
  | 'PROVIDER_REJECTED_REQUEST'
  | 'PROVIDER_SERVER_ERROR'
  | 'PROVIDER_HTTP_ERROR'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_EGRESS_REFUSED'
  | 'PROVIDER_RESPONSE_UNUSABLE'
  /**
   * The request never reached an HTTP answer: the transport itself broke (socket closed, connect
   * refused/reset, DNS). Not a verdict about the key, the quota or the recording — see
   * {@link networkFailureCauseCode}.
   */
  | 'PROVIDER_NETWORK'

function providerHttpFailureReason(status: number | null): VoiceInputProviderFailureReason {
  if (status !== null && PROVIDER_BUSY_HTTP_STATUS.has(status)) return 'PROVIDER_BUSY'
  if (status === PROVIDER_RATE_LIMIT_HTTP_STATUS) return 'PROVIDER_RATE_LIMITED'
  if (status !== null && status >= 400 && status < 500) return 'PROVIDER_REJECTED_REQUEST'
  if (status !== null && status >= 500) return 'PROVIDER_SERVER_ERROR'
  return 'PROVIDER_HTTP_ERROR'
}

function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name
  return name === 'TimeoutError'
}

/**
 * The transport's own codes for "this request never got an answer": the socket broke, the
 * connection was refused or reset, the connect or the DNS phase failed. Every one of them is
 * transient — the same endpoint may answer the next time — and none of them says anything about
 * the key, the quota or the recording.
 */
const NETWORK_CAUSE_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_DESTROYED',
  'UND_ERR_REQ_RETRY',
])

/**
 * The cause code of a TRANSPORT failure, or `null` when the error is not one.
 *
 * A `fetch` that never receives an HTTP answer rejects with `TypeError: fetch failed` and puts the
 * real reason in `cause`; the message alone is the wrapper's. MEASURED on the failed job `79aea1a4`
 * (owner's 90-minute recording, 2026-10-10): that raw `TypeError` was mapped by nothing on the way
 * up — `providerFetch` rethrows it, the attempt accounting persists and rethrows it unchanged, this
 * file's provider catch matched none of its branches and rethrew it, `fallbackTrigger` refused it
 * because it is not a `VoiceInputError`, and the piece loop rethrew it because it could not name
 * it. One transient socket error on ONE of three parallel pieces therefore killed the whole job,
 * with no log line and no piece kept. Naming it here is what lets the piece loop retry it, the
 * registry fallback answer it, and the run end as a gap instead of a failure.
 *
 * Only the code is returned, never the cause's message: a socket error can carry an address, and
 * the log lines this feeds must not.
 */
export function networkFailureCauseCode(error: unknown): string | null {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  if (typeof code === 'string' && code && NETWORK_CAUSE_CODES.has(code)) return code
  // undici wraps every transport failure of this class in the same `TypeError`, coded or not. A
  // failure with no code we know is still "no answer", never a provider verdict.
  if (error instanceof TypeError && error.message === 'fetch failed')
    return typeof code === 'string' && code ? code : 'FETCH_FAILED'
  return null
}

const TRANSCRIPTION_INSTRUCTION =
  'Transcribe the speech in this audio recording verbatim, in the language that is spoken. ' +
  'Do not translate, summarise, answer, correct or add anything. ' +
  'Return JSON with "text" = the complete transcript (an empty string when there is no speech) ' +
  'and "language" = the BCP-47 code of the spoken language.'

/**
 * Appended to {@link TRANSCRIPTION_INSTRUCTION} only when a caller sets `coarse_time_marks`, which
 * is the audio-presentation job path and nothing else. A `/work` voice note is sent the instruction
 * above and nothing more, byte for byte.
 *
 * The model is ASKED for marks, never trusted with them: `voiceInputModelRegistry` states no timing
 * capability for any listed model (no field for it, and no `note` mentions timestamps or offsets),
 * so what comes back is validated against the recording's own duration by
 * {@link normalizeCoarseTimeMarks} and dropped where it is malformed, out of range or running
 * backwards. The last sentence is the reason a short recording keeps today's behaviour when the
 * model cannot answer the request: no surviving mark means no stored mark, never a guessed one.
 */
const TIME_MARK_INSTRUCTION =
  ' Prefix every paragraph or speaker turn in "text" with the time mark [hh:mm:ss] at which it ' +
  'begins in the recording, as the very first characters of that line, for example "[00:01:07] ". ' +
  'Take the times from the audio itself; if you cannot tell when a passage begins, write that ' +
  'passage without a time mark instead of inventing one.'

/**
 * `[hh:mm:ss]` — the stored format the long-recording path already writes (its `formatTimeMark`),
 * which `audioPresentationGrounding`/`audioPresentationOutline` read as a sentence's `source.mark`.
 * Reused here deliberately: one mark format in a stored transcript, not a second one.
 */
const TIME_MARK_HHMMSS = /^\[\s*(\d{1,2}):(\d{2}):(\d{2})\s*\]\s*/
/** `[mm:ss]`, what a model tends to write for a recording under an hour; normalized to the above. */
const TIME_MARK_MMSS = /^\[\s*(\d{2}):(\d{2})\s*\]\s*/
/** Anything bracket-shaped and clock-like a line starts with: an attempted mark, valid or not. */
const TIME_MARK_ATTEMPT = /^\[\s*[0-9:\s]+\]\s*/

export interface CoarseTimeMarks {
  /**
   * The transcript in the stored `[hh:mm:ss]` line-prefix format. Every mark the model wrote that
   * did not survive validation is gone from it, prefix included, so an unmarked transcript is
   * byte-identical to today's.
   */
  text: string
  /** The marks that survived, in transcript order. Empty = no marks stored. */
  marks: string[]
  /** Marks the model wrote that were dropped; kept for the caller's log line, never stored. */
  dropped: number
}

/**
 * Validates and canonicalizes the coarse time marks of ONE short recording's transcript.
 *
 * `durationSeconds` is that recording's own length. A mark survives only when it is strictly
 * formatted (`[hh:mm:ss]` or `[mm:ss]`, minute and second parts two digits and below 60), lies
 * within `[0, durationSeconds]`, and does not run backwards against the last surviving mark.
 * Anything else is dropped — removed from the line, never shifted, never replaced by an estimate.
 * Without a known duration no mark can be range-checked, so none survives.
 */
export function normalizeCoarseTimeMarks(
  text: string,
  durationSeconds: number | null
): CoarseTimeMarks {
  const limit =
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
      ? durationSeconds
      : null
  const marks: string[] = []
  let dropped = 0
  let previous = -1
  const lines = text.split('\n').map((line) => {
    const attempted = TIME_MARK_ATTEMPT.exec(line)
    if (!attempted) return line
    // The sentence the model prefixed; kept whatever happens to its mark, never dropped with it.
    const rest = line.slice(attempted[0].length)
    const full = TIME_MARK_HHMMSS.exec(line)
    const short = full ? null : TIME_MARK_MMSS.exec(line)
    const hours = full ? Number(full[1]) : 0
    const minutes = full ? Number(full[2]) : short ? Number(short[1]) : NaN
    const secs = full ? Number(full[3]) : short ? Number(short[2]) : NaN
    const seconds = hours * 3600 + minutes * 60 + secs
    const wellFormed =
      (full !== null || short !== null) &&
      Number.isFinite(seconds) &&
      minutes >= 0 &&
      minutes < 60 &&
      secs >= 0 &&
      secs < 60
    const inRange = limit !== null && seconds >= 0 && seconds <= limit
    if (!wellFormed || !inRange || seconds < previous) {
      dropped += 1
      return rest
    }
    previous = seconds
    const two = (value: number) => String(value).padStart(2, '0')
    const mark = `[${two(Math.floor(seconds / 3600))}:${two(Math.floor((seconds % 3600) / 60))}:${two(Math.floor(seconds % 60))}]`
    marks.push(mark)
    return rest ? `${mark} ${rest}` : mark
  })
  return { text: lines.join('\n'), marks, dropped }
}

interface ProviderTranscript {
  text: string
  language: string | null
  usage: VoiceInputUsage | null
  attempts: number
}

type FetchProvider = (
  url: string,
  init: RequestInit,
  options?: ProviderFetchOptions
) => Promise<Response>

interface StoredRecording {
  versionId: string
  isWorkCapture: boolean
  mime: string
  bucket: string
  path: string
  durationMs: number | null
  /** Stored byte size of this version; `null` when the row carries none. */
  sizeBytes: number | null
  /** The recording's title, else its file name without extension; names its derived files. */
  name: string
}

/** The authorized recording as other voice-input code may see it (no bytes, no key). */
export type VoiceInputRecording = Readonly<StoredRecording>

/** One transcribed piece of a recording, produced by `openSegmentTranscriber`. */
export interface VoiceInputSegmentTranscript {
  text: string
  language: string | null
  usage: VoiceInputUsage | null
  provider: string
  /** The model that produced `text`. */
  model: string
  selected_model: string
  fallback_used: boolean
  primary_failure: VoiceInputPrimaryFailure | null
  provider_attempts: number
}

/**
 * Sends pieces of ONE authorized recording through the same model selection, fallback rule,
 * retries and usage accounting as a whole recording. The provider key stays inside.
 */
export interface VoiceInputSegmentTranscriber {
  selected_model: string
  provider: string
  transcribe(input: { mime: string; bytes: Buffer }): Promise<VoiceInputSegmentTranscript>
}

interface VoiceInputDependencies {
  db?: Kysely<any>
  settingsResolver?: Pick<TenantEffectiveAISettingsResolver, 'resolveAIRuntimeSettings'>
  apiKeys?: Pick<typeof tenantApiKeyService, 'findActiveKeyForProvider' | 'getTenantApiKey'>
  accounting?: Pick<ProviderAttemptAccounting, 'execute'>
  fetchProvider?: FetchProvider
  policyResolver?: {
    resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null>
  }
  downloadBytes?: (bucket: string, path: string) => Promise<Buffer | null>
  /** `null` = the seam is absent. Defaults to detecting it on the shared `assetService`. */
  captureTranscriptWriter?: CaptureTranscriptWriter | null
  /** Backoff wait between provider attempts; replaceable so tests do not sleep. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Raw `ai_runtime.voice_input_fallback_model`: `undefined` = never set, `null` = off. */
  readStoredFallbackModel?: (tenantId: string) => Promise<string | null | undefined>
  /** Raw `ai_runtime` value, read for the compare list. */
  readAiRuntimeSetting?: (tenantId: string) => Promise<Record<string, unknown> | null>
}

/**
 * A primary failure that another model can plausibly answer: the provider was busy, broke, or did
 * not answer. A rejected request, an unusable or incomplete answer, a refused egress, a budget
 * refusal and anything unclassified stop the chain — the fallback would either fail the same way
 * or must not be reached at all.
 */
const FALLBACK_TRIGGER_REASONS: ReadonlySet<string> = new Set([
  'PROVIDER_BUSY',
  'PROVIDER_RATE_LIMITED',
  // Quotas are counted per model, so another model on the same key can still answer. A billing
  // or credential problem is the key's own and would fail the fallback the same way.
  'PROVIDER_QUOTA_EXHAUSTED',
  'PROVIDER_SERVER_ERROR',
  'PROVIDER_TIMEOUT',
  // A broken socket says nothing about the selected model, and the registry's fallback model can
  // sit on another provider entirely: this is exactly the failure another model may still answer.
  'PROVIDER_NETWORK',
] satisfies VoiceInputProviderFailureReason[])

function fallbackTrigger(error: unknown): VoiceInputError | null {
  if (!(error instanceof VoiceInputError)) return null
  if (
    error.code !== 'VOICE_PROVIDER_BUSY' &&
    error.code !== 'VOICE_PROVIDER_KEY_ISSUE' &&
    error.code !== 'VOICE_INPUT_PROVIDER_ERROR'
  )
    return null
  const reason = error.details?.reason
  return typeof reason === 'string' && FALLBACK_TRIGGER_REASONS.has(reason) ? error : null
}

function primaryFailureOf(model: string, error: VoiceInputError): VoiceInputPrimaryFailure {
  const details = error.details ?? {}
  return {
    model,
    code: error.code,
    reason: typeof details.reason === 'string' ? details.reason : null,
    provider_status: typeof details.provider_status === 'number' ? details.provider_status : null,
    provider_error_status:
      typeof details.provider_error_status === 'string' ? details.provider_error_status : null,
    provider_message:
      typeof details.provider_message === 'string' ? details.provider_message : null,
    attempts: typeof details.attempts === 'number' ? details.attempts : null,
    quota_metric: typeof details.quota_metric === 'string' ? details.quota_metric : null,
    quota_limit: typeof details.quota_limit === 'number' ? details.quota_limit : null,
    quota_free_tier: typeof details.quota_free_tier === 'boolean' ? details.quota_free_tier : null,
    retry_after_ms: typeof details.retry_after_ms === 'number' ? details.retry_after_ms : null,
    available_again_at:
      typeof details.available_again_at === 'string' ? details.available_again_at : null,
  }
}

/** Quota facts for an error or a compare variant; every field `null` unless the provider said it. */
function keyIssueDetails(issue: ProviderKeyIssue | null, nowMs: number) {
  return {
    quota_metric: issue?.quotaMetric ?? null,
    quota_limit: issue?.quotaLimit ?? null,
    quota_free_tier: issue?.freeTier ?? null,
    retry_after_ms: issue?.retryAfterMs ?? null,
    available_again_at:
      issue && issue.retryAfterMs !== null
        ? new Date(nowMs + issue.retryAfterMs).toISOString()
        : null,
  }
}

function detectCaptureTranscriptWriter(): CaptureTranscriptWriter | null {
  const candidate = (assetService as unknown as Record<string, unknown>)
    .persistWorkCaptureAudioTranscript
  return typeof candidate === 'function'
    ? (input) => (candidate as CaptureTranscriptWriter).call(assetService, input)
    : null
}

function normalizeMime(value: unknown): string {
  return typeof value === 'string' ? (value.split(';', 1)[0] ?? '').trim().toLowerCase() : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function storedDurationMs(metadata: unknown): number | null {
  const record = asRecord(metadata)
  if (!record) return null
  const ms = tokenCount(record.duration_ms)
  if (ms !== null) return Math.round(ms)
  const seconds = tokenCount(record.duration_seconds)
  if (seconds !== null) return Math.round(seconds * 1000)
  // A Work recording carries the length its recorder measured (whole seconds, declared by the
  // owner's client at upload). It is not probed from the container here.
  const captureSeconds = tokenCount(asRecord(record.capture_media)?.duration_seconds)
  return captureSeconds === null ? null : Math.round(captureSeconds * 1000)
}

/** A plain-text transcript as sent: trimmed, and without a markdown code fence around it. */
function plainTranscriptText(value: string): string {
  const fenced = /^\s*```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```\s*$/.exec(value)
  return (fenced?.[1] ?? value).trim()
}

/** Provider prose is shown to people and stored, so links and anything key-shaped are removed. */
function sanitizeProviderText(value: string): string | null {
  const text = value
    .replace(/https?:\/\/\S+/gi, '[link]')
    // Key-shaped only: long AND mixing digits with letters. A quota metric name stays readable.
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? text.slice(0, 300) : null
}

/** `Retry-After` in seconds, or Google's `RetryInfo.retryDelay` ("17s"), as milliseconds. */
function providerRetryHintMs(response: Response, body: string): number | null {
  const header = Number(response.headers.get('retry-after'))
  if (Number.isFinite(header) && header > 0) return Math.ceil(header * 1000)
  try {
    const details = asRecord(asRecord(JSON.parse(body))?.error)?.details
    for (const entry of Array.isArray(details) ? details : []) {
      const delay = asRecord(entry)?.retryDelay
      const match = typeof delay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(delay) : null
      if (match) return Math.ceil(Number(match[1]) * 1000)
    }
  } catch {
    // No hint is a normal answer.
  }
  return null
}

/** The provider's own words and its symbolic status (e.g. `UNAVAILABLE`), when it sent them. */
function providerErrorFields(body: string, preserveMessage = false): {
  message: string | null
  /** Unsanitised; only ever handed to the classifier, never shown or stored. */
  rawMessage: string | null
  status: string | null
} {
  try {
    const error = asRecord(asRecord(JSON.parse(body))?.error)
    const message = error?.message
    const status = error?.status
    return {
      message: typeof message === 'string' ? sanitizeProviderText(message) : null,
      rawMessage: typeof message === 'string' ? (preserveMessage ? message : message.slice(0, 4000)) : null,
      status: typeof status === 'string' && /^[A-Z_]{1,64}$/.test(status) ? status : null,
    }
  } catch {
    return { message: null, rawMessage: null, status: null }
  }
}

async function defaultDownloadBytes(bucket: string, path: string): Promise<Buffer | null> {
  const download = await getSupabaseServiceClient().storage.from(bucket).download(path)
  if (download.error || !download.data) return null
  return Buffer.from(await download.data.arrayBuffer())
}

export class VoiceInputTranscriptionService {
  private readonly deps: VoiceInputDependencies

  constructor(dependencies: VoiceInputDependencies = {}) {
    this.deps = dependencies
  }

  // Collaborators are resolved on first use so importing this module opens no connection.
  private get db(): Kysely<any> {
    return (this.deps.db ??= getDatabase() as Kysely<any>)
  }

  private get settingsResolver() {
    return (this.deps.settingsResolver ??=
      TenantEffectiveAISettingsResolver.forDatabase(getDatabase()))
  }

  private get apiKeys() {
    return (this.deps.apiKeys ??= tenantApiKeyService)
  }

  private get accounting() {
    return (this.deps.accounting ??= new ProviderAttemptAccounting(getDatabase()))
  }

  /**
   * The model one run transcribes with. `model` is an explicit choice of the CALLER (a process's
   * own transcription setting); absent or empty, the workspace's voice input model is read exactly
   * as before, so every caller that names none is untouched. An id the registry does not know
   * answers `null` — the existing VOICE_INPUT_MODEL_NOT_CONFIGURED refusal, never a borrowed model.
   */
  private async resolveModel(
    tenantId: string,
    model?: string | null
  ): Promise<VoiceInputModelCapability | null> {
    const wanted = model?.trim()
    if (wanted) return getVoiceInputModelCapability(wanted)
    const settings = await this.settingsResolver.resolveAIRuntimeSettings(tenantId)
    return settings.voiceInputModel ? getVoiceInputModelCapability(settings.voiceInputModel) : null
  }

  /** Effective fallback: registry-approved, not the primary, and its provider key is stored. */
  private async resolveFallback(
    tenantId: string,
    primary: VoiceInputModelCapability
  ): Promise<{
    capability: VoiceInputModelCapability
    credentialId: string
    isDefault: boolean
  } | null> {
    const stored = await (
      this.deps.readStoredFallbackModel ??
      (async (id: string) =>
        storedVoiceInputFallbackModel(await tenantSettingsService.getSetting(id, 'ai_runtime')))
    )(tenantId)
    const { capability, isDefault } = resolveVoiceInputFallbackModel({
      primary: primary.model,
      stored,
    })
    if (!capability) return null
    const credentialId = await this.findCredentialId(tenantId, capability)
    return credentialId ? { capability, credentialId, isDefault } : null
  }

  /**
   * Read-only view of the last persisted attempt per model. A failure to read it (e.g. the ledger
   * is not readable in this context) yields an empty list: the status must never fail over it.
   */
  private async readProviderStates(
    tenantId: string,
    models: VoiceInputModelCapability[]
  ): Promise<VoiceInputProviderState[]> {
    const states: VoiceInputProviderState[] = []
    try {
      for (const capability of models) {
        const last = await this.db
          .selectFrom('ai_provider_attempt as a')
          .innerJoin('ai_provider_attempt_outcome as o', 'o.attempt_id', 'a.id')
          .select([
            'o.terminal_status as terminal_status',
            'o.http_status as http_status',
            'o.ended_at as ended_at',
            'o.provider_error_code as provider_error_code',
          ])
          .where('a.tenant_id', '=', tenantId)
          .where('a.requested_model', '=', capability.model)
          .orderBy('a.started_at', 'desc')
          .limit(1)
          .executeTakeFirst()
        if (!last) continue
        const ok = last.terminal_status === 'succeeded'
        const reason =
          !ok && typeof last.provider_error_code === 'string' ? last.provider_error_code : null
        const notice = reason
          ? await this.db
              .selectFrom('user_notification')
              .select('metadata')
              .where('tenant_id', '=', tenantId)
              .where('type', '=', 'provider.key_issue')
              .where('dedupe_key', 'like', `provider.key_issue:%:${capability.model}:${reason}:%`)
              .orderBy('created_at', 'desc')
              .limit(1)
              .executeTakeFirst()
          : null
        const metadata = asRecord(notice?.metadata)
        states.push({
          model: capability.model,
          provider: capability.provider,
          last_status: ok ? 'ok' : 'failed',
          last_at: last.ended_at ? new Date(last.ended_at).toISOString() : null,
          http_status: typeof last.http_status === 'number' ? last.http_status : null,
          reason,
          available_again_at:
            typeof metadata?.available_again_at === 'string' ? metadata.available_again_at : null,
          quota_limit: typeof metadata?.quota_limit === 'number' ? metadata.quota_limit : null,
          quota_free_tier:
            typeof metadata?.quota_free_tier === 'boolean' ? metadata.quota_free_tier : null,
        })
      }
    } catch (error) {
      console.error('[voice-input] provider state could not be read', {
        error_name: error instanceof Error ? error.name : 'unknown',
      })
      return []
    }
    return states
  }

  /** Compare mode list for a workspace; empty = off. */
  private async resolveCompareModels(tenantId: string): Promise<VoiceInputModelCapability[]> {
    const value = await (
      this.deps.readAiRuntimeSetting ??
      ((id: string) => tenantSettingsService.getSetting<Record<string, unknown>>(id, 'ai_runtime'))
    )(tenantId)
    return resolveVoiceInputCompareModels(value)
  }

  private async findCredentialId(
    tenantId: string,
    capability: VoiceInputModelCapability
  ): Promise<string | null> {
    for (const name of VOICE_INPUT_PROVIDER_CREDENTIAL_NAMES[capability.provider]) {
      const row = await this.apiKeys.findActiveKeyForProvider(tenantId, name)
      if (row) return row.id
    }
    return null
  }

  /** Secret-free readiness for the caller's workspace. */
  async getStatus(context: Pick<VoiceInputContext, 'tenantId'>): Promise<VoiceInputStatus> {
    const capability = await this.resolveModel(context.tenantId)
    if (!capability) {
      return {
        ready: false,
        code: 'VOICE_INPUT_MODEL_NOT_CONFIGURED',
        model: null,
        provider: null,
        credential_configured: false,
        fallback_model: null,
        fallback_is_default: false,
        compare_models: [],
        provider_states: [],
      }
    }
    const credentialId = await this.findCredentialId(context.tenantId, capability)
    const fallback = await this.resolveFallback(context.tenantId, capability)
    const compare = await this.resolveCompareModels(context.tenantId)
    const inUse = [capability, ...(fallback ? [fallback.capability] : []), ...compare].filter(
      (entry, index, all) => all.findIndex((other) => other.model === entry.model) === index
    )
    return {
      provider_states: await this.readProviderStates(context.tenantId, inUse),
      compare_models: compare.map((entry) => entry.model),
      fallback_model: fallback?.capability.model ?? null,
      fallback_is_default: fallback?.isDefault ?? false,
      ready: credentialId !== null,
      code: credentialId === null ? 'VOICE_INPUT_PROVIDER_KEY_MISSING' : null,
      model: capability.model,
      provider: capability.provider,
      credential_configured: credentialId !== null,
    }
  }

  private async loadRecording(
    assetId: string,
    context: VoiceInputContext
  ): Promise<StoredRecording> {
    // Owner filter on top of RLS: a recording is private to the person who made it, so a tenant
    // admin who is not the owner is answered exactly like a missing asset.
    const row = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as av', (join) =>
        join.onRef('av.asset_id', '=', 'a.id').onRef('av.version_number', '=', 'a.current_version')
      )
      .select([
        'a.no_ai_usage as no_ai_usage',
        'a.work_capture_id as work_capture_id',
        'a.processing_authorized_at as processing_authorized_at',
        'av.id as version_id',
        'a.mime as asset_mime',
        'av.mime as version_mime',
        'av.status as version_status',
        'av.storage_bucket as storage_bucket',
        'av.storage_path as storage_path',
        'av.metadata as version_metadata',
        'av.size_bytes as version_size_bytes',
        'a.title as asset_title',
        'a.original_filename as asset_filename',
      ])
      .where('a.id', '=', assetId)
      .where('a.tenant_id', '=', context.tenantId)
      .where('a.owner_id', '=', context.userId)
      .where('a.deleted_at', 'is', null)
      .where('av.deleted_at', 'is', null)
      .executeTakeFirst()

    if (!row) throw new VoiceInputError('ASSET_NOT_FOUND', 'Recording not found.')
    if (!row.storage_bucket || !row.storage_path || row.version_status === 'uploading') {
      throw new VoiceInputError('ASSET_NOT_READY', 'The recording has not finished uploading.')
    }
    // Both refusals happen before any byte leaves storage, let alone reaches a provider.
    if (row.no_ai_usage) {
      throw new VoiceInputError(
        'ASSET_AI_USAGE_DISABLED',
        'AI use is switched off for this recording.'
      )
    }
    const isWorkCapture = row.work_capture_id !== null && row.work_capture_id !== undefined
    if (isWorkCapture && !row.processing_authorized_at) {
      throw new VoiceInputError(
        'ASSET_PROCESSING_NOT_AUTHORIZED',
        'The owner has not authorized processing of this recording.'
      )
    }

    const storedMime = normalizeMime(row.version_mime) || normalizeMime(row.asset_mime)
    const mime = PROVIDER_AUDIO_MIME[storedMime]
    if (!mime) {
      throw new VoiceInputError('UNSUPPORTED_AUDIO_TYPE', 'This file type cannot be transcribed.', {
        mime: storedMime || null,
      })
    }

    return {
      versionId: row.version_id,
      isWorkCapture,
      mime,
      bucket: row.storage_bucket,
      path: row.storage_path,
      durationMs: storedDurationMs(row.version_metadata),
      sizeBytes: tokenCount(Number(row.version_size_bytes ?? Number.NaN)),
      name:
        (typeof row.asset_title === 'string' && row.asset_title.trim()) ||
        (typeof row.asset_filename === 'string'
          ? row.asset_filename.replace(/\.[A-Za-z0-9]{1,8}$/, '').trim()
          : '') ||
        'Aufnahme',
    }
  }

  /**
   * The asset access check of the transcription route, on its own: owner, tenant, not deleted,
   * AI use allowed, Work capture processing authorized, transcribable type. Nothing is downloaded
   * and no model or key is looked at.
   */
  async authorizeRecording(
    assetId: string,
    context: VoiceInputContext
  ): Promise<VoiceInputRecording> {
    return this.loadRecording(assetId, this.scopedContext(context))
  }

  private scopedContext(context: VoiceInputContext): VoiceInputContext {
    const tenantId = context.tenantId?.trim()
    const userId = context.userId?.trim()
    if (!tenantId || !userId) {
      throw new Error('Voice input requires an authenticated tenant and user.')
    }
    return { tenantId, userId, requestId: context.requestId, jobId: context.jobId }
  }

  /**
   * For a recording too long for one request: the caller cuts it and hands the pieces over one by
   * one. Model, key, fallback, retries and accounting are exactly those of `transcribe`; compare
   * mode is not applied to pieces. Every piece repeats the authorization read directly before
   * egress and refuses when the recording is no longer the version that was authorized.
   */
  async openSegmentTranscriber(
    assetId: string,
    context: VoiceInputContext,
    recording: VoiceInputRecording,
    /** `model`: transcribe the pieces with this registry model instead of the workspace's. */
    options: { model?: string | null } = {}
  ): Promise<VoiceInputSegmentTranscriber> {
    const scoped = this.scopedContext(context)
    const capability = await this.resolveModel(scoped.tenantId, options.model)
    if (!capability) {
      throw new VoiceInputError(
        'VOICE_INPUT_MODEL_NOT_CONFIGURED',
        'No voice input model is selected in the AI settings.'
      )
    }
    const credentialId = await this.findCredentialId(scoped.tenantId, capability)
    if (!credentialId) {
      throw new VoiceInputError(
        'VOICE_INPUT_PROVIDER_KEY_MISSING',
        'The workspace has no active key for the selected voice input provider.',
        { provider: capability.provider }
      )
    }
    const { apiKey } = await this.apiKeys.getTenantApiKey(scoped.tenantId, credentialId)
    return {
      selected_model: capability.model,
      provider: capability.provider,
      transcribe: async ({ mime, bytes }) => {
        const current = await this.loadRecording(assetId, scoped)
        if (
          current.versionId !== recording.versionId ||
          current.bucket !== recording.bucket ||
          current.path !== recording.path
        ) {
          throw new VoiceInputError(
            'ASSET_NOT_READY',
            'The recording changed while it was being transcribed. Nothing further was sent.'
          )
        }
        const { result, used, primaryFailure } = await this.transcribeWithFallback({
          assetId,
          scoped,
          capability,
          credentialId,
          apiKey,
          recording,
          mime,
          bytes,
        })
        return {
          text: result.text,
          language: result.language,
          usage: result.usage,
          provider: used.provider,
          model: used.model,
          selected_model: capability.model,
          fallback_used: primaryFailure !== null,
          primary_failure: primaryFailure,
          provider_attempts: result.attempts,
        }
      },
    }
  }

  /** The selected model, and the fallback model when the selected one does not deliver. */
  private async transcribeWithFallback(input: {
    assetId: string
    scoped: VoiceInputContext
    capability: VoiceInputModelCapability
    credentialId: string
    apiKey: string
    recording: Pick<StoredRecording, 'versionId' | 'bucket' | 'path'>
    mime: string
    bytes: Buffer
    /** See `callGoogleGenerateContent`; the fallback model is asked the same way. */
    coarseTimeMarks?: boolean
  }): Promise<{
    result: ProviderTranscript
    used: VoiceInputModelCapability
    primaryFailure: VoiceInputPrimaryFailure | null
  }> {
    const { assetId, scoped, capability, credentialId, apiKey, recording, bytes } = input
    const tenantId = scoped.tenantId
    let used = capability
    let primaryFailure: VoiceInputPrimaryFailure | null = null
    let result: ProviderTranscript
    try {
      result = await this.callGoogleGenerateContent({
        context: scoped,
        capability,
        credentialId,
        apiKey,
        mime: input.mime,
        bytes,
        coarseTimeMarks: input.coarseTimeMarks,
      })
    } catch (error) {
      const trigger = fallbackTrigger(error)
      const fallback = trigger ? await this.resolveFallback(tenantId, capability) : null
      if (!trigger || !fallback) throw error
      primaryFailure = primaryFailureOf(capability.model, trigger)
      // Class only, no provider prose: which model did not deliver, why, and who takes over.
      console.warn('[voice-input] selected model did not deliver; sending to fallback model', {
        tenant_id: tenantId,
        request_id: scoped.requestId ?? null,
        model: capability.model,
        fallback_model: fallback.capability.model,
        reason: primaryFailure.reason,
        provider_status: primaryFailure.provider_status,
        provider_error_status: primaryFailure.provider_error_status,
        attempts: primaryFailure.attempts,
      })
      const fallbackKey =
        fallback.credentialId === credentialId
          ? apiKey
          : (await this.apiKeys.getTenantApiKey(tenantId, fallback.credentialId)).apiKey
      // Seconds have passed since the last authorization read; the same recording is about to be
      // disclosed a second time, so the same read decides again.
      const still = await this.loadRecording(assetId, scoped)
      if (
        still.versionId !== recording.versionId ||
        still.bucket !== recording.bucket ||
        still.path !== recording.path
      ) {
        throw new VoiceInputError(
          'ASSET_NOT_READY',
          'The recording changed while it was being transcribed. Nothing further was sent.'
        )
      }
      try {
        result = await this.callGoogleGenerateContent({
          context: scoped,
          capability: fallback.capability,
          credentialId: fallback.credentialId,
          apiKey: fallbackKey,
          mime: input.mime,
          bytes,
          coarseTimeMarks: input.coarseTimeMarks,
        })
      } catch (fallbackError) {
        if (fallbackError instanceof VoiceInputError) {
          // Both models are named: the fallback's own failure class, and why it was asked at all.
          throw new VoiceInputError(fallbackError.code, fallbackError.message, {
            ...(fallbackError.details ?? {}),
            model: fallback.capability.model,
            fallback_attempted: true,
            primary_failure: primaryFailure,
          })
        }
        throw fallbackError
      }
      used = fallback.capability
      result = { ...result, attempts: result.attempts + (primaryFailure.attempts ?? 0) }
    }
    return { result, used, primaryFailure }
  }

  async transcribe(
    assetId: string,
    context: VoiceInputContext,
    /**
     * `compare: false`: the selected model with its fallback only, whatever compare mode says.
     * `model`: a registry model this run transcribes with instead of the workspace's voice model.
     * `coarse_time_marks`: ask the model for a `[hh:mm:ss]` line mark per paragraph or speaker turn
     * and store the validated marks in `text` — the audio-presentation job path only. Absent or
     * false (every `/work` voice note) leaves the prompt and the stored text exactly as they are.
     */
    options: { compare?: boolean; model?: string | null; coarse_time_marks?: boolean } = {}
  ): Promise<VoiceInputTranscription> {
    const tenantId = context.tenantId?.trim()
    const userId = context.userId?.trim()
    if (!tenantId || !userId) {
      throw new Error('Voice input requires an authenticated tenant and user.')
    }
    const scoped: VoiceInputContext = {
      tenantId,
      userId,
      requestId: context.requestId,
      jobId: context.jobId,
    }

    const capability = await this.resolveModel(tenantId, options.model)
    if (!capability) {
      throw new VoiceInputError(
        'VOICE_INPUT_MODEL_NOT_CONFIGURED',
        'No voice input model is selected in the AI settings.'
      )
    }
    const credentialId = await this.findCredentialId(tenantId, capability)
    if (!credentialId) {
      throw new VoiceInputError(
        'VOICE_INPUT_PROVIDER_KEY_MISSING',
        'The workspace has no active key for the selected voice input provider.',
        { provider: capability.provider }
      )
    }

    const recording = await this.loadRecording(assetId, scoped)
    const bytes = await (this.deps.downloadBytes ?? defaultDownloadBytes)(
      recording.bucket,
      recording.path
    )
    if (!bytes || bytes.byteLength === 0) {
      throw new VoiceInputError('ASSET_NOT_READY', 'The recording has no stored audio yet.')
    }

    const { apiKey } = await this.apiKeys.getTenantApiKey(tenantId, credentialId)

    // The download and the key read above are awaited, so a revoke, a trash or a `no_ai_usage`
    // switch can commit in between. Nothing can undo a disclosure, so the same authorization read
    // runs again directly before egress: owner, tenant, not deleted, AI use allowed and, for a
    // Work capture, processing still authorized (each refused with its own typed error), and it
    // must still describe the exact version whose bytes are in hand.
    const current = await this.loadRecording(assetId, scoped)
    if (
      current.versionId !== recording.versionId ||
      current.bucket !== recording.bucket ||
      current.path !== recording.path ||
      current.isWorkCapture !== recording.isWorkCapture
    ) {
      throw new VoiceInputError(
        'ASSET_NOT_READY',
        'The recording changed while it was being prepared. Nothing was sent.'
      )
    }

    const startedAt = new Date()
    const coarseTimeMarks = options.coarse_time_marks === true
    // Work captures use the editable primary and its failure-only fallback. Historical compare
    // settings remain available to other callers, but never multiply a new Work recording's calls.
    const compareModels =
      recording.isWorkCapture || options.compare === false
        ? []
        : await this.resolveCompareModels(tenantId)
    if (compareModels.length > 0) {
      const compared = await this.transcribeCompare({
        assetId,
        scoped,
        primary: capability,
        models: compareModels,
        knownKeys: new Map([[credentialId, apiKey]]),
        recording,
        bytes,
        startedAt,
        coarseTimeMarks,
      })
      return this.withCoarseTimeMarks(compared, coarseTimeMarks, recording.durationMs)
    }
    const { result, used, primaryFailure } = await this.transcribeWithFallback({
      assetId,
      scoped,
      capability,
      credentialId,
      apiKey,
      recording,
      mime: recording.mime,
      bytes,
      coarseTimeMarks,
    })

    const transcription: VoiceInputTranscription = {
      asset_id: assetId,
      asset_version_id: recording.versionId,
      request_id: scoped.requestId ?? null,
      started_at: startedAt.toISOString(),
      text: result.text,
      language: result.language,
      provider: used.provider,
      model: used.model,
      model_used: used.model,
      selected_model: capability.model,
      fallback_used: primaryFailure !== null,
      primary_failure: primaryFailure,
      compare_used: false,
      transcripts: [],
      audio: {
        mime: recording.mime,
        size_bytes: bytes.byteLength,
        duration_ms: recording.durationMs,
      },
      usage: result.usage,
      cost: null,
      provider_attempts: result.attempts,
      persisted: null,
    }
    if (recording.isWorkCapture) {
      transcription.persisted = await this.persistCaptureTranscript(
        transcription,
        scoped,
        startedAt
      )
    }
    return this.withCoarseTimeMarks(transcription, coarseTimeMarks, recording.durationMs)
  }

  /**
   * Stores the validated coarse time marks of a short recording's transcript, in the long path's
   * `[hh:mm:ss]` line-prefix format, so the presentation's numbered-sentence machinery attaches the
   * nearest preceding mark exactly as it already does for a long recording. Not requested: the same
   * object back, untouched. Requested and nothing survived validation: no marks stored — the text
   * is returned as the model wrote it minus the unusable prefixes, never with an invented time.
   */
  private withCoarseTimeMarks(
    transcription: VoiceInputTranscription,
    requested: boolean,
    durationMs: number | null
  ): VoiceInputTranscription {
    if (!requested || !transcription.text) return transcription
    const { text, marks, dropped } = normalizeCoarseTimeMarks(
      transcription.text,
      durationMs === null ? null : durationMs / 1000
    )
    if (dropped > 0 || marks.length === 0) {
      // Which marks did not survive is diagnosis, not provider prose: counts only, no text.
      console.info('[voice-input] coarse time marks validated', {
        asset_id: transcription.asset_id,
        request_id: transcription.request_id,
        model: transcription.model_used,
        kept: marks.length,
        dropped,
      })
    }
    return text === transcription.text ? transcription : { ...transcription, text }
  }

  /**
   * Compare mode: the same stored recording goes to every listed model at once. Each model has
   * its own bounded retries, its own accounted attempts and its own budget check; one failing
   * does not hold the others back, and nobody stands in for a model that failed — its typed
   * reason is the result. The single `text` is the selected model's if it answered, else the
   * first that did.
   */
  private async transcribeCompare(input: {
    assetId: string
    scoped: VoiceInputContext
    primary: VoiceInputModelCapability
    models: VoiceInputModelCapability[]
    knownKeys: Map<string, string>
    recording: StoredRecording
    bytes: Buffer
    startedAt: Date
    /** Every compared model is asked the same way; only the chosen `text` is normalized. */
    coarseTimeMarks?: boolean
  }): Promise<VoiceInputTranscription> {
    const { tenantId } = input.scoped
    const now = this.deps.now ?? Date.now
    // Keys are read one after the other before anything is sent; the calls then run together.
    const prepared: Array<{
      capability: VoiceInputModelCapability
      credentialId: string | null
      apiKey: string | null
    }> = []
    for (const capability of input.models) {
      const credentialId = await this.findCredentialId(tenantId, capability)
      let apiKey: string | null = null
      if (credentialId) {
        apiKey =
          input.knownKeys.get(credentialId) ??
          (await this.apiKeys.getTenantApiKey(tenantId, credentialId)).apiKey
        input.knownKeys.set(credentialId, apiKey)
      }
      prepared.push({ capability, credentialId, apiKey })
    }

    const usages = new Map<string, VoiceInputUsage | null>()
    const variants: VoiceInputTranscriptVariant[] = await Promise.all(
      prepared.map(async ({ capability, credentialId, apiKey }) => {
        const began = now()
        const base = {
          model: capability.model,
          provider: capability.provider,
          created_at: new Date().toISOString(),
        }
        const failed = (
          code: string,
          details: Record<string, unknown> = {}
        ): VoiceInputTranscriptVariant => ({
          ...base,
          status: 'failed',
          text: null,
          language: null,
          latency_ms: Math.max(0, now() - began),
          tokens: null,
          provider_attempts: typeof details.attempts === 'number' ? details.attempts : null,
          failure: {
            code,
            reason: typeof details.reason === 'string' ? details.reason : null,
            provider_status:
              typeof details.provider_status === 'number' ? details.provider_status : null,
            provider_error_status:
              typeof details.provider_error_status === 'string'
                ? details.provider_error_status
                : null,
            provider_message:
              typeof details.provider_message === 'string' ? details.provider_message : null,
            attempts: typeof details.attempts === 'number' ? details.attempts : null,
            quota_limit: typeof details.quota_limit === 'number' ? details.quota_limit : null,
            quota_free_tier:
              typeof details.quota_free_tier === 'boolean' ? details.quota_free_tier : null,
            available_again_at:
              typeof details.available_again_at === 'string' ? details.available_again_at : null,
          },
        })
        if (!credentialId || !apiKey) return failed('VOICE_INPUT_PROVIDER_KEY_MISSING')
        try {
          const result = await this.callGoogleGenerateContent({
            context: input.scoped,
            capability,
            credentialId,
            apiKey,
            mime: input.recording.mime,
            bytes: input.bytes,
            coarseTimeMarks: input.coarseTimeMarks,
          })
          usages.set(capability.model, result.usage)
          return {
            ...base,
            status: 'ok' as const,
            text: result.text,
            language: result.language,
            latency_ms: Math.max(0, now() - began),
            tokens: result.usage
              ? {
                  input: result.usage.input_tokens,
                  audio_input: result.usage.audio_input_tokens,
                  output: result.usage.output_tokens,
                  total: result.usage.total_tokens,
                }
              : null,
            provider_attempts: result.attempts,
            failure: null,
          }
        } catch (error) {
          if (error instanceof VoiceInputError) return failed(error.code, error.details)
          // Not a class this file knows: named as unknown, never dressed up as a provider reason.
          console.error('[voice-input] compare model failed outside the known classes', {
            model: capability.model,
            error_name: error instanceof Error ? error.name : 'unknown',
          })
          return failed('INTERNAL_SERVER_ERROR')
        }
      })
    )

    const chosen =
      variants.find((entry) => entry.status === 'ok' && entry.model === input.primary.model) ??
      variants.find((entry) => entry.status === 'ok')
    if (!chosen || chosen.text === null) {
      const lead =
        variants.find((entry) => entry.model === input.primary.model) ?? variants[0] ?? null
      const code = lead?.failure?.code
      throw new VoiceInputError(
        code && code in STATUS_BY_CODE
          ? (code as VoiceInputErrorCode)
          : 'VOICE_INPUT_PROVIDER_ERROR',
        'None of the compared voice input models returned a transcript.',
        { ...(lead?.failure ?? {}), model: lead?.model ?? null, transcripts: variants }
      )
    }

    const transcription: VoiceInputTranscription = {
      asset_id: input.assetId,
      asset_version_id: input.recording.versionId,
      request_id: input.scoped.requestId ?? null,
      started_at: input.startedAt.toISOString(),
      text: chosen.text,
      language: chosen.language,
      provider: chosen.provider,
      model: chosen.model,
      model_used: chosen.model,
      selected_model: input.primary.model,
      fallback_used: false,
      primary_failure: null,
      compare_used: true,
      transcripts: variants,
      audio: {
        mime: input.recording.mime,
        size_bytes: input.bytes.byteLength,
        duration_ms: input.recording.durationMs,
      },
      usage: usages.get(chosen.model) ?? null,
      cost: null,
      provider_attempts: variants.reduce((sum, entry) => sum + (entry.provider_attempts ?? 0), 0),
      persisted: null,
    }
    if (input.recording.isWorkCapture) {
      transcription.persisted = await this.persistCaptureTranscript(
        transcription,
        input.scoped,
        input.startedAt
      )
    }
    return transcription
  }

  /**
   * Hands a complete transcript (a valid empty one included) of a Work capture to the canonical
   * private writer, which rechecks owner, tenant, version and authorization and owns the storage.
   * A refusal or failure there is never reported as success; the paid transcript travels in the
   * error's details so the owner's session does not have to buy it twice.
   */
  private async persistCaptureTranscript(
    transcription: VoiceInputTranscription,
    context: VoiceInputContext,
    startedAt: Date
  ): Promise<VoiceInputTranscription['persisted']> {
    const writer =
      this.deps.captureTranscriptWriter === undefined
        ? detectCaptureTranscriptWriter()
        : this.deps.captureTranscriptWriter
    if (!writer) return null
    try {
      const stored = await writer({
        tenantId: context.tenantId,
        userId: context.userId,
        assetId: transcription.asset_id,
        assetVersionId: transcription.asset_version_id,
        text: transcription.text,
        language: transcription.language,
        provider: transcription.provider,
        model: transcription.model,
        selectedModel: transcription.selected_model,
        fallbackUsed: transcription.fallback_used,
        primaryFailureReason: transcription.primary_failure?.reason ?? null,
        primaryFailureDetail: transcription.primary_failure
          ? [
              transcription.primary_failure.provider_status,
              transcription.primary_failure.provider_error_status,
              transcription.primary_failure.provider_message,
            ]
              .filter((part) => part !== null)
              .join(' · ') || null
          : null,
        ...(transcription.compare_used ? { variants: transcription.transcripts } : {}),
        requestId: transcription.request_id,
        startedAt,
      })
      return {
        coverage: typeof stored?.coverage === 'string' ? stored.coverage : null,
        empty: typeof stored?.empty === 'boolean' ? stored.empty : null,
      }
    } catch (error) {
      throw new VoiceInputError(
        'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED',
        'The recording was transcribed, but the transcript could not be stored.',
        {
          reason: error instanceof Error ? error.name : 'unknown',
          transcription,
        }
      )
    }
  }

  private async callGoogleGenerateContent(input: {
    context: VoiceInputContext
    capability: VoiceInputModelCapability
    credentialId: string
    apiKey: string
    mime: string
    bytes: Buffer
    /**
     * Ask for coarse `[hh:mm:ss]` line marks (audio-presentation job only; default false). A model
     * without structured output keeps its measured request shape — the recording alone, no
     * instruction part — so it is never asked and its transcript simply carries no marks.
     */
    coarseTimeMarks?: boolean
  }): Promise<ProviderTranscript> {
    const { tenantId, userId, requestId, jobId } = input.context
    const sleep =
      this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const now = this.deps.now ?? Date.now
    // Always the provider's own host: the key is never sent to a stored custom base URL.
    const endpoint = `${GOOGLE_GENERATE_BASE_URL}/models/${encodeURIComponent(input.capability.model)}:generateContent`
    const policy = await (this.deps.policyResolver ?? providerEgressPolicyService).resolveForTenant(
      tenantId,
      endpoint
    )
    const fetchProvider = this.deps.fetchProvider ?? providerFetch
    // A model without structured output gets the recording alone: no instruction, no response
    // schema, no generation config (measured: that is what gemini-3.5-transcribe answers to).
    const structured = input.capability.structured_output !== false
    // Off (every `/work` voice note): the instruction is the unchanged constant, so the request
    // body is byte-identical to what this path sent before time marks existed.
    const instruction = input.coarseTimeMarks
      ? TRANSCRIPTION_INSTRUCTION + TIME_MARK_INSTRUCTION
      : TRANSCRIPTION_INSTRUCTION
    const audioPart = {
      inline_data: { mime_type: input.mime, data: input.bytes.toString('base64') },
    }
    const requestBody = !structured
      ? JSON.stringify({ contents: [{ role: 'user', parts: [audioPart] }] })
      : JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: instruction }, audioPart],
            },
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: { text: { type: 'STRING' }, language: { type: 'STRING' } },
              required: ['text'],
            },
          },
        })

    const firstStartedAt = now()
    let rateLimitedAttempts = 0
    for (let attempt = 1; ; attempt += 1) {
      let providerStatus: number | null = null
      let providerMessage: string | null = null
      let providerErrorStatus: string | null = null
      let providerRetryHintMsValue: number | null = null
      // Filled where the provider's answer is read; a property, so the catch sees the value.
      const observed: { issue: ProviderKeyIssue | null } = { issue: null }

      try {
        const value = await this.accounting.execute({
          tenantId,
          actorUserId: userId,
          servicePrincipal: 'voice-input',
          logicalRequestId: requestId ?? null,
          jobId: jobId ?? null,
          workload: 'voice_input.transcription',
          runtimeKey: 'voice_input.transcription',
          lane: 'voice-input',
          provider: input.capability.provider,
          model: input.capability.model,
          credentialId: input.credentialId,
          protocol: input.capability.transport,
          endpoint,
          // No `itemCount`: an observed item unit makes the budget settle this call as
          // "not token-priced", which kept the cost unknown even where a token price exists.
          timeoutMs: PROVIDER_TIMEOUT_MS,
          // Audio token counts are only known from the provider's answer; no ceiling is invented.
          reservationEstimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: null,
            complete: false,
          },
          execute: async (lifecycle) => {
            const response = await fetchProvider(
              endpoint,
              {
                method: 'POST',
                headers: { 'x-goog-api-key': input.apiKey, 'Content-Type': 'application/json' },
                body: requestBody,
                signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
              },
              {
                tenantId,
                attemptId: lifecycle.attemptId,
                providerBudgetAdmission: lifecycle.providerBudgetAdmission,
                policy: policy ?? undefined,
                timeoutMs: PROVIDER_TIMEOUT_MS,
              }
            )
            providerStatus = response.status
            if (!response.ok) {
              const errorBody = await response.text().catch(() => '')
              const fields = providerErrorFields(errorBody, response.status === 402)
              providerRetryHintMsValue = providerRetryHintMs(response, errorBody)
              providerMessage = response.status === 402
                ? redactProviderErrorMessage(fields.rawMessage, [input.apiKey])
                : fields.message
              providerErrorStatus = fields.status
              const failureDetail = {
                errorStatus: fields.status,
                message: response.status === 402 ? providerMessage : fields.rawMessage,
                retryAfterMs: providerRetryHintMsValue,
              }
              observed.issue = classifyProviderKeyIssue({
                httpStatus: response.status,
                detail: failureDetail,
              })
              throw new AccountedProviderCallError(
                'PROVIDER_HTTP_ERROR',
                `Voice input provider rejected the request with status ${response.status}.`,
                response.status,
                failureDetail
              )
            }

            const payload = asRecord(await response.json().catch(() => null))
            const usageMetadata = asRecord(payload?.usageMetadata)
            const rawPromptDetails = usageMetadata?.promptTokensDetails
            const promptDetails: unknown[] = Array.isArray(rawPromptDetails) ? rawPromptDetails : []
            const audioTokens = tokenCount(
              asRecord(promptDetails.find((entry) => asRecord(entry)?.modality === 'AUDIO'))
                ?.tokenCount
            )
            const usage: VoiceInputUsage | null = usageMetadata
              ? {
                  input_tokens: tokenCount(usageMetadata.promptTokenCount),
                  audio_input_tokens: audioTokens,
                  output_tokens: tokenCount(usageMetadata.candidatesTokenCount),
                  total_tokens: tokenCount(usageMetadata.totalTokenCount),
                }
              : null
            // The ledger's parser reads the OpenAI-shaped usage object, so the provider's own
            // counts are handed over in that shape. Only reported numbers are included.
            const ledgerUsage = Object.fromEntries(
              Object.entries({
                input_tokens: usage?.input_tokens,
                input_audio_tokens: usage?.audio_input_tokens,
                // The ledger's shape counts reasoning inside the output, as the provider bills it;
                // Google reports the two separately.
                output_tokens:
                  typeof usage?.output_tokens === 'number'
                    ? usage.output_tokens + (tokenCount(usageMetadata?.thoughtsTokenCount) ?? 0)
                    : usage?.output_tokens,
                total_tokens: usage?.total_tokens,
                reasoning_tokens: tokenCount(usageMetadata?.thoughtsTokenCount),
              }).filter(([, value]) => typeof value === 'number')
            )
            const accounted = {
              response,
              usagePayload: Object.keys(ledgerUsage).length ? { usage: ledgerUsage } : undefined,
              reportedModel:
                typeof payload?.modelVersion === 'string' ? payload.modelVersion : null,
            }

            const rawCandidates = payload?.candidates
            const candidate = asRecord(Array.isArray(rawCandidates) ? rawCandidates[0] : null)
            const finishReason =
              typeof candidate?.finishReason === 'string' ? candidate.finishReason : null
            const parts = asRecord(candidate?.content)?.parts
            const raw = (Array.isArray(parts) ? parts : [])
              .filter((part) => asRecord(part)?.thought !== true)
              .map((part) => asRecord(part)?.text)
              .filter((text): text is string => typeof text === 'string')
              .join('')

            // Usage is real even when the answer is unusable, so the attempt is accounted as
            // delivered and the verdict travels in the value.
            if (finishReason !== 'STOP') {
              const blockReason = asRecord(payload?.promptFeedback)?.blockReason
              return {
                ...accounted,
                value: {
                  kind: 'incomplete' as const,
                  reason:
                    finishReason ??
                    (typeof blockReason === 'string' ? blockReason : 'NO_CANDIDATE'),
                },
              }
            }
            if (!structured) {
              // Plain answer: the transcription part if the model sent one, else its text parts.
              // No language is reported, so none is claimed.
              const transcribed = (Array.isArray(parts) ? parts : [])
                .map((part) => asRecord(asRecord(part)?.audioTranscription)?.text)
                .filter((text): text is string => typeof text === 'string')
              return {
                ...accounted,
                value: {
                  kind: 'ok' as const,
                  text: plainTranscriptText(transcribed.length ? transcribed.join(' ') : raw),
                  language: null,
                  usage,
                },
              }
            }
            let parsed: Record<string, unknown> | null = null
            try {
              parsed = asRecord(JSON.parse(raw))
            } catch {
              parsed = null
            }
            if (!parsed || typeof parsed.text !== 'string') {
              return { ...accounted, value: { kind: 'invalid' as const } }
            }
            const language =
              typeof parsed.language === 'string' && parsed.language.trim()
                ? parsed.language.trim()
                : null
            return {
              ...accounted,
              value: { kind: 'ok' as const, text: parsed.text, language, usage },
            }
          },
        } satisfies AccountedProviderExecution<
          | { kind: 'ok'; text: string; language: string | null; usage: VoiceInputUsage | null }
          | { kind: 'incomplete'; reason: string }
          | { kind: 'invalid' }
        >)
        if (value.kind === 'incomplete') {
          throw new VoiceInputError(
            'VOICE_INPUT_TRANSCRIPT_INCOMPLETE',
            'The provider stopped before the transcript was complete.',
            { finish_reason: value.reason, attempts: attempt }
          )
        }
        if (value.kind === 'invalid') {
          throw new VoiceInputError(
            'VOICE_INPUT_PROVIDER_ERROR',
            'The provider returned no usable transcript.',
            {
              provider_status: providerStatus,
              provider_message: null,
              reason: 'PROVIDER_RESPONSE_UNUSABLE' satisfies VoiceInputProviderFailureReason,
              attempts: attempt,
            }
          )
        }
        return { text: value.text, language: value.language, usage: value.usage, attempts: attempt }
      } catch (error) {
        const providerFailure = classifyProviderFailure(error, input.capability.provider)
        if (error instanceof VoiceInputError) throw error
        // The budget boundary is asked again for every attempt; a refusal ends the request.
        if (error instanceof AIBudgetExceededError) {
          throw new VoiceInputError('AI_BUDGET_EXCEEDED', error.message, { attempts: attempt - 1 })
        }
        const httpFailure =
          error instanceof AccountedProviderCallError && error.code === 'PROVIDER_HTTP_ERROR'
        const issue = httpFailure ? observed.issue : null
        if (issue && issue.reason !== 'PROVIDER_RATE_LIMITED') {
          // Not a matter of asking again: the key itself cannot be served right now.
          throw new VoiceInputError(
            'VOICE_PROVIDER_KEY_ISSUE',
            issue.reason === 'PROVIDER_QUOTA_EXHAUSTED'
              ? 'The quota of the stored provider key is used up for this model.'
              : issue.reason === 'PROVIDER_BILLING_REQUIRED'
                ? 'The provider requires billing before it serves the stored key.'
                : 'The provider rejected the stored key.',
            {
              provider_failure: providerFailure,
              provider_status: providerStatus,
              provider_error_status: providerErrorStatus,
              provider_message: providerMessage,
              reason: issue.reason satisfies VoiceInputProviderFailureReason,
              ...keyIssueDetails(issue, now()),
              attempts: attempt,
              retryable: false,
            }
          )
        }
        const httpReason = httpFailure ? providerHttpFailureReason(providerStatus) : null
        if (httpReason === 'PROVIDER_BUSY' || httpReason === 'PROVIDER_RATE_LIMITED') {
          const rateLimited = httpReason === 'PROVIDER_RATE_LIMITED'
          if (rateLimited) rateLimitedAttempts += 1
          const hint: number | null = providerRetryHintMsValue
          const wait = rateLimited
            ? rateLimitedAttempts < PROVIDER_RATE_LIMIT_MAX_ATTEMPTS
              ? (hint ?? PROVIDER_RATE_LIMIT_DEFAULT_WAIT_MS)
              : undefined
            : PROVIDER_BUSY_BACKOFF_MS[attempt - 1]
          if (
            attempt < PROVIDER_BUSY_MAX_ATTEMPTS &&
            wait !== undefined &&
            now() - firstStartedAt + wait <= PROVIDER_BUSY_RETRY_WINDOW_MS
          ) {
            await sleep(wait)
            continue
          }
          throw new VoiceInputError(
            'VOICE_PROVIDER_BUSY',
            rateLimited
              ? 'The voice input provider is limiting requests for this key right now.'
              : 'The voice input model is overloaded right now. Try again in a moment.',
            {
              provider_failure: providerFailure,
              provider_status: providerStatus,
              provider_error_status: providerErrorStatus,
              provider_message: providerMessage,
              reason: httpReason,
              ...keyIssueDetails(issue, now()),
              retry_after_ms: issue?.retryAfterMs ?? hint,
              attempts: attempt,
              retryable: true,
            }
          )
        }
        if (error instanceof AccountedProviderCallError || error instanceof ProviderEgressError) {
          const reason: VoiceInputProviderFailureReason = httpFailure
            ? providerHttpFailureReason(providerStatus)
            : error.code === 'PROVIDER_EGRESS_TIMEOUT'
              ? 'PROVIDER_TIMEOUT'
              : error instanceof ProviderEgressError
                ? 'PROVIDER_EGRESS_REFUSED'
                : 'PROVIDER_HTTP_ERROR'
          throw new VoiceInputError(
            'VOICE_INPUT_PROVIDER_ERROR',
            'The voice input provider did not return a transcript.',
            {
              provider_failure: providerFailure,
              provider_status: providerStatus,
              provider_error_status: providerErrorStatus,
              provider_message: providerMessage,
              reason,
              // The underlying code as it was before `reason` became a closed set.
              cause_code: error.code,
              attempts: attempt,
            }
          )
        }
        if (isTimeoutError(error)) {
          throw new VoiceInputError(
            'VOICE_INPUT_PROVIDER_ERROR',
            'The voice input provider did not answer in time.',
            {
              provider_failure: providerFailure,
              provider_status: providerStatus,
              provider_error_status: null,
              provider_message: null,
              reason: 'PROVIDER_TIMEOUT' satisfies VoiceInputProviderFailureReason,
              attempts: attempt,
            }
          )
        }
        const networkCause = networkFailureCauseCode(error)
        if (networkCause !== null) {
          // No HTTP answer at all, so nothing here is the key's or the recording's fault. Named,
          // because an unnamed error of this class used to escape as a raw `TypeError` and take the
          // whole run with it: it now triggers the fallback model and, at piece level, one gap.
          throw new VoiceInputError(
            'VOICE_INPUT_PROVIDER_ERROR',
            'The voice input provider could not be reached.',
            {
              provider_failure: providerFailure,
              provider_status: null,
              provider_error_status: null,
              provider_message: null,
              reason: 'PROVIDER_NETWORK' satisfies VoiceInputProviderFailureReason,
              cause_code: networkCause,
              attempts: attempt,
              retryable: true,
            }
          )
        }
        throw error
      }
    }
  }
}

export const voiceInputTranscriptionService = new VoiceInputTranscriptionService()

/**
 * The one entry other Core code calls. `context` must come from the authenticated request and the
 * call must run inside that request, whose database tenant/user context is what RLS binds to.
 */
export function transcribeCaptureAudio(
  assetId: string,
  context: VoiceInputContext
): Promise<VoiceInputTranscription> {
  return voiceInputTranscriptionService.transcribe(assetId, context)
}
