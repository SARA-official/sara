import { redactProviderErrorMessage } from './providerErrorMessage'
import { getCapabilityByModel, getProviderModelCapability } from '../capabilities/modelRegistry'
import { getVoiceInputModelCapability } from '../capabilities/voiceInputModelRegistry'
import type { LocalModelIncident } from './localModelProblem'

/**
 * # What a provider says when the problem is the KEY, not the request
 *
 * Decided 2026-10-08: when a provider key hits a quota, a rate limit, a billing requirement or
 * is no longer valid, SARA says so in plain words where it happens and raises a notification.
 * The owner found a daily free-tier quota only by reading a raw provider message.
 *
 * This file is the single, pure classifier for that. It reads only what the provider answered
 * (HTTP status, symbolic status, message, retry hint). Whatever it cannot tell stays `null`:
 * a class is never guessed from the model name or the workload.
 */

export type ProviderKeyIssueReason =
  /** The key's allowance is used up for a long window (daily / monthly / prepaid). */
  | 'PROVIDER_QUOTA_EXHAUSTED'
  /** Short-window throttling; asking again shortly is expected to work. */
  | 'PROVIDER_RATE_LIMITED'
  /** The provider wants billing set up or paid before it serves this key. */
  | 'PROVIDER_BILLING_REQUIRED'
  /** The key is missing, wrong, revoked or not permitted. */
  | 'PROVIDER_CREDENTIAL_INVALID'

/** The reasons a person has to act on; a short rate limit passes by itself. */
export const PROVIDER_KEY_ISSUE_NOTIFY_REASONS: ReadonlySet<ProviderKeyIssueReason> = new Set([
  'PROVIDER_QUOTA_EXHAUSTED',
  'PROVIDER_BILLING_REQUIRED',
  'PROVIDER_CREDENTIAL_INVALID',
])

export interface ProviderFailureDetail {
  /** The provider's symbolic status, e.g. `RESOURCE_EXHAUSTED`, `insufficient_quota`. */
  errorStatus?: string | null
  /** The provider's own message, raw. It is parsed here and never passed on unsanitised. */
  message?: string | null
  /** `Retry-After` / the provider's retry delay, in milliseconds. */
  retryAfterMs?: number | null
}

export interface ProviderKeyIssue {
  providerMessage?: string | null
  reason: ProviderKeyIssueReason
  /** Milliseconds until the provider expects to serve the key again; `null` = not stated. */
  retryAfterMs: number | null
  /** The provider's quota metric name, e.g. `…/generate_content_free_tier_requests`. */
  quotaMetric: string | null
  /** The limit value the provider named for that metric. */
  quotaLimit: number | null
  /** True only when the provider's metric says so; `null` = not stated. */
  freeTier: boolean | null
}

/** A window longer than this is not "try again in a moment" any more. */
const QUOTA_WINDOW_MIN_MS = 10 * 60 * 1000

const METRIC_PATTERN =
  /Quota exceeded for metric:\s*([A-Za-z0-9_./-]{3,160})\s*,\s*limit:\s*(\d{1,15})/i
const RETRY_IN_PATTERN = /retry in\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)/i

/** Documented Qwen billing codes, not a substring guess from an arbitrary bad request. */
export function qwenBillingStatus(detail?: ProviderFailureDetail | null): string | null {
  const match = /^(?:[a-z0-9_]+\.)*(Arrearage|PostpaidBillOverdue)$/i.exec(detail?.errorStatus ?? '')
  return match ? /PostpaidBillOverdue/i.test(match[1]) ? 'PostpaidBillOverdue' : 'Arrearage' : null
}

export function isProviderContentInspectionFailure(detail?: ProviderFailureDetail | null): boolean {
  return /^(?:[a-z0-9_]+\.)*data_inspection_failed$/i.test(detail?.errorStatus ?? '')
}

/** "8h17m6.6s", "45s", "2m" -> milliseconds. */
export function parseProviderDelayMs(value: string): number | null {
  let total = 0
  let matched = false
  for (const part of value.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
    matched = true
    const amount = Number(part[1])
    const unit = (part[2] ?? '').toLowerCase()
    total += amount * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000)
  }
  return matched && Number.isFinite(total) && total > 0 ? Math.ceil(total) : null
}

export function classifyProviderKeyIssue(input: {
  httpStatus: number | null | undefined
  detail?: ProviderFailureDetail | null
}): ProviderKeyIssue | null {
  const status = typeof input.httpStatus === 'number' ? input.httpStatus : null
  if (status === null) return null
  if (isProviderContentInspectionFailure(input.detail)) return null
  const message = typeof input.detail?.message === 'string' ? input.detail.message : ''
  const errorStatus =
    typeof input.detail?.errorStatus === 'string' ? input.detail.errorStatus.toUpperCase() : ''

  const metric = METRIC_PATTERN.exec(message)
  const quotaMetric = metric?.[1] ?? null
  const quotaLimit = metric ? Number(metric[2]) : null
  const freeTier = quotaMetric ? (/free[_-]?tier/i.test(quotaMetric) ? true : null) : null
  const hinted =
    typeof input.detail?.retryAfterMs === 'number' && input.detail.retryAfterMs > 0
      ? input.detail.retryAfterMs
      : null
  const spoken = RETRY_IN_PATTERN.exec(message)
  const retryAfterMs = hinted ?? (spoken?.[1] ? parseProviderDelayMs(spoken[1]) : null)
  const base = { retryAfterMs, quotaMetric, quotaLimit, freeTier }
  const billing = { reason: 'PROVIDER_BILLING_REQUIRED' as const, ...base,
    ...(message ? { providerMessage: redactProviderErrorMessage(message) } : {}) }

  if (status === 402) return billing
  if (status === 400 && qwenBillingStatus(input.detail)) return billing
  if (
    (status === 403 || status === 400 || status === 429) &&
    /billing (account|is|has|must|needs|not)|enable billing|payment required|billing_not_active|billing_hard_limit/i.test(
      message
    ) &&
    !quotaMetric
  ) {
    return billing
  }
  if (
    status === 401 ||
    errorStatus === 'UNAUTHENTICATED' ||
    (status === 403 && (errorStatus === 'PERMISSION_DENIED' || errorStatus === '')) ||
    (status === 400 && /api key (not valid|expired|not found)|API_KEY_INVALID/i.test(message))
  ) {
    return { reason: 'PROVIDER_CREDENTIAL_INVALID', ...base }
  }
  if (status === 429) {
    const longWindow =
      (retryAfterMs !== null && retryAfterMs >= QUOTA_WINDOW_MIN_MS) ||
      /per[ _-]?day|daily|per[ _-]?month|monthly/i.test(`${quotaMetric ?? ''} ${message}`) ||
      errorStatus === 'INSUFFICIENT_QUOTA' ||
      /insufficient_quota/i.test(message) ||
      /\btoken[ -]plan\s+\d+[ -]month\s+quota\s+has\s+been\s+exhausted\b/i.test(message)
    // A named quota metric with a short retry is still the per-minute window.
    return { reason: longWindow ? 'PROVIDER_QUOTA_EXHAUSTED' : 'PROVIDER_RATE_LIMITED', ...base }
  }
  return null
}

function clock(date: Date, locale: 'de' | 'en', timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(locale === 'de' ? 'de-AT' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }).format(date)
  } catch {
    return date.toISOString().slice(11, 16) + ' UTC'
  }
}

/**
 * The plain sentence for a notification. Only stated facts are used: a limit or a time the
 * provider did not give is left out rather than filled in.
 */
export function describeProviderKeyIssue(input: {
  locale: 'de' | 'en'
  provider: string
  model: string
  issue: ProviderKeyIssue
  availableAgainAt: Date | null
  timeZone: string
}): { title: string; body: string } {
  const { locale, provider, issue } = input
  const de = locale === 'de'
  const selected = getCapabilityByModel(input.model)
  const handle = (selected?.nativeModel ?? input.model).trim().replace(/^models\//, '')
  // The model-list request carries a pseudo model, not a catalog entry: name the list, not the pseudo name.
  const model =
    handle === 'provider-control-plane'
      ? de
        ? 'Modellliste'
        : 'model list'
      : getProviderModelCapability({ provider, model: handle })?.label ??
        getVoiceInputModelCapability(handle)?.label ??
        selected?.label.replace(/^models\//, '') ??
        handle
  const limit =
    issue.quotaLimit !== null
      ? de
        ? ` (Limit ${issue.quotaLimit}${issue.freeTier ? ', kostenloser Tarif' : ''})`
        : ` (limit ${issue.quotaLimit}${issue.freeTier ? ', free tier' : ''})`
      : issue.freeTier
        ? de
          ? ' (kostenloser Tarif)'
          : ' (free tier)'
        : ''
  const again = input.availableAgainAt
    ? de
      ? ` Wieder verfügbar ab ${clock(input.availableAgainAt, 'de', input.timeZone)}.`
      : ` Available again from ${clock(input.availableAgainAt, 'en', input.timeZone)}.`
    : ''
  const where = de
    ? ' Schlüssel und Tarif prüfen: Einstellungen › KI.'
    : ' Check the key and plan: Settings › AI.'
  if (issue.reason === 'PROVIDER_QUOTA_EXHAUSTED') {
    return de
      ? {
          title: `${provider}-Kontingent erschöpft: ${model}`,
          body: `Das Kontingent des hinterlegten ${provider}-Schlüssels für ${model} ist erschöpft${limit}.${again}${where}`,
        }
      : {
          title: `${provider} quota exhausted: ${model}`,
          body: `The stored ${provider} key has used up its quota for ${model}${limit}.${again}${where}`,
        }
  }
  if (issue.reason === 'PROVIDER_BILLING_REQUIRED') {
    const providerMessage = redactProviderErrorMessage(issue.providerMessage)
    const explanation = providerMessage ? ` ${providerMessage}` : ''
    return de
      ? {
          title: `${provider} verlangt Abrechnung: ${model}`,
          body: `${provider} bedient den hinterlegten Schlüssel für ${model} erst, wenn die Abrechnung beim Anbieter eingerichtet oder ausgeglichen ist.${explanation}${where}`,
        }
      : {
          title: `${provider} requires billing: ${model}`,
          body: `${provider} will not serve the stored key for ${model} until billing is set up or settled with the provider.${explanation}${where}`,
        }
  }
  if (issue.reason === 'PROVIDER_CREDENTIAL_INVALID') {
    return de
      ? {
          title: `${provider}-Schlüssel abgelehnt: ${model}`,
          body: `${provider} hat den hinterlegten Schlüssel für ${model} abgelehnt (ungültig, widerrufen oder ohne Berechtigung).${where}`,
        }
      : {
          title: `${provider} key rejected: ${model}`,
          body: `${provider} rejected the stored key for ${model} (invalid, revoked or not permitted).${where}`,
        }
  }
  return de
    ? {
        title: `${provider} drosselt Anfragen: ${model}`,
        body: `${provider} begrenzt gerade die Anfragen des hinterlegten Schlüssels für ${model}${limit}.${again}`,
      }
    : {
        title: `${provider} is rate limiting: ${model}`,
        body: `${provider} is limiting requests of the stored key for ${model} right now${limit}.${again}`,
      }
}

/** What accounting knows about a failed provider call, handed to whoever registered as observer. */
export interface ProviderFailureObservation {
  tenantId: string
  actorUserId: string | null
  provider: string
  model: string
  credentialId: string | null
  workload: string
  error: unknown
  /** The call went to a model on the operator's own server. Its texts name that, not a provider. */
  localModel?: Pick<LocalModelIncident, 'mode' | 'fallback'>
}

type ProviderFailureObserver = (observation: ProviderFailureObservation) => Promise<void>

let providerFailureObserver: ProviderFailureObserver | null = null

/**
 * One observer per process, registered at startup. Accounting stays free of any import that
 * opens a database or reads the environment; a process that registers nothing notifies nobody.
 */
export function registerProviderFailureObserver(observer: ProviderFailureObserver | null): void {
  providerFailureObserver = observer
}

/** Puts the safe cause on the error itself, for whoever shows it later. Reports nothing. */
export async function attachProviderFailure(observation: ProviderFailureObservation): Promise<void> {
  const observed = await readProviderFailure(observation.error)
  const failure = classifyProviderFailure({ httpStatus: observed.httpStatus, providerDetail: observed.detail, cause: observation.error },
    observation.localModel?.mode === 'custom' ? 'custom model' : observation.localModel ? 'local model' : observation.provider)
  if (failure && observation.error && typeof observation.error === 'object') {
    try { Object.assign(observation.error, { provider_failure: failure }) } catch { /* Frozen SDK error. */ }
  }
}

/** Never throws and never changes the outcome of the provider call it reports on. */
export async function emitProviderFailure(observation: ProviderFailureObservation): Promise<void> {
  await attachProviderFailure(observation)
  if (!providerFailureObserver) return
  try {
    await providerFailureObserver(observation)
  } catch (error) {
    console.error('[provider-key-issue] observer failed', {
      provider: observation.provider,
      model: observation.model,
      error_name: error instanceof Error ? error.name : 'unknown',
    })
  }
}

/**
 * Reads the provider's own account of a failure from the error accounting saw: the detail a
 * caller attached, or the still unread body of a carried HTTP response (read from a clone, so the
 * SDK's own parsing is untouched).
 */
export async function readProviderFailure(
  error: unknown
): Promise<{ httpStatus: number | null; detail: ProviderFailureDetail | null }> {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null
  const httpStatus = typeof record?.httpStatus === 'number' ? record.httpStatus : null
  const attached = record?.providerDetail
  if (attached && typeof attached === 'object') {
    return { httpStatus, detail: attached as ProviderFailureDetail }
  }
  const response = record?.response
  if (httpStatus === null || !(response instanceof Response) || response.bodyUsed) {
    return { httpStatus, detail: null }
  }
  try {
    const header = Number(response.headers.get('retry-after'))
    const text = (await response.clone().text()).slice(0, 8000)
    let message: string | null = text || null
    let errorStatus: string | null = null
    try {
      const parsed = JSON.parse(text) as { error?: Record<string, unknown> | string }
      const body = typeof parsed?.error === 'object' && parsed.error ? parsed.error : null
      if (body) {
        if (typeof body.message === 'string') message = body.message
        const symbolic = body.status ?? body.code ?? body.type
        if (typeof symbolic === 'string') {
          errorStatus = symbolic
          // The symbolic code is part of what the classifier reads (e.g. insufficient_quota).
          message = `${message ?? ''} ${symbolic}`.trim()
        }
      } else if (typeof parsed?.error === 'string') {
        message = parsed.error
      }
    } catch {
      // Not JSON: the raw text is the message.
    }
    return {
      httpStatus,
      detail: {
        errorStatus,
        message,
        retryAfterMs: Number.isFinite(header) && header > 0 ? Math.ceil(header * 1000) : null,
      },
    }
  } catch {
    return { httpStatus, detail: null }
  }
}

/** Safe, portable cause carried by chat notices and job errors; never provider response prose. */
export interface ProviderFailure {
  provider: string
  reason:
    | 'unavailable'
    | 'timeout'
    | 'connection'
    | 'rate_limit'
    | 'quota'
    | 'billing'
    | 'credentials'
    | 'data_inspection_failed'
    | 'request_rejected'
    /** No complete enforceable workspace-budget admission was available before provider egress. */
    | 'budget_unavailable'
    /** The selected provider/model has no complete effective price for an enforced reservation. */
    | 'price_unavailable'
    /** The enforced workspace AI budget refused this request because its limit was reached. */
    | 'budget_exhausted'
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  google: 'Google', gemini: 'Google', openai: 'OpenAI', anthropic: 'Anthropic',
  deepseek: 'DeepSeek', openrouter: 'OpenRouter', 'openrouter.ai': 'OpenRouter', groq: 'Groq', zhipu: 'Z.ai',
  zai: 'Z.ai', 'z.ai': 'Z.ai', bigmodel: 'Z.ai', qwen: 'Qwen', dashscope: 'Qwen', aliyun: 'Qwen', alibaba: 'Alibaba', cohere: 'Cohere', jina: 'Jina',
  'local model': 'Local model', 'custom model': 'Custom model', 'foss-custom': 'Custom model',
  mistral: 'Mistral', elevenlabs: 'ElevenLabs', assemblyai: 'AssemblyAI',
  brave: 'Brave', serper: 'Serper',
}
export function providerFailureLabel(provider: string): string {
  return PROVIDER_LABELS[provider.trim().toLowerCase()] ?? 'AI'
}
const KEY_FAILURE_REASON: Record<ProviderKeyIssueReason, ProviderFailure['reason']> = {
  PROVIDER_QUOTA_EXHAUSTED: 'quota', PROVIDER_RATE_LIMITED: 'rate_limit',
  PROVIDER_BILLING_REQUIRED: 'billing', PROVIDER_CREDENTIAL_INVALID: 'credentials',
}

/** Call only with provider provenance from an accounted request or its retained typed error. */
export function classifyProviderFailure(error: unknown, provider?: string): ProviderFailure | null {
  const seen = new Set<unknown>()
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 8 && !seen.has(current); depth++) {
    seen.add(current)
    const entry = current as Record<string, any>
    const attached = entry.provider_failure ?? entry.details?.provider_failure
    if (attached && typeof attached.provider === 'string' &&
        ['unavailable', 'timeout', 'connection', 'rate_limit', 'quota', 'billing', 'credentials',
          'budget_unavailable', 'price_unavailable', 'budget_exhausted', 'data_inspection_failed', 'request_rejected'].includes(attached.reason)) {
      // Labels can only come from the closed provider catalogue, including on stored replay.
      return { provider: providerFailureLabel(attached.provider), reason: attached.reason }
    }
    if (provider) {
      const details = entry.details ?? {}
      const status = entry.httpStatus ?? details.provider_status ??
        (entry.name !== 'VoiceInputError' ? entry.status : null)
      const detail = entry.providerDetail ?? {
        errorStatus: details.provider_error_status ?? entry.error?.code ?? entry.error?.type,
        message: details.provider_message ?? entry.error?.message,
        retryAfterMs: details.retry_after_ms,
      }
      const issue = classifyProviderKeyIssue({ httpStatus: status, detail })
      if (entry.code === 'OUTLINE_MODEL_TIMEOUT' && entry.cause) {
        current = entry.cause
        continue
      }
      const code = entry.code ?? details.reason
      const reasonCode = details.reason ?? code
      let reason: ProviderFailure['reason'] | null = isProviderContentInspectionFailure(detail)
        ? 'data_inspection_failed' : issue ? KEY_FAILURE_REASON[issue.reason] : null
      // A keyless server has no provider key or bill to check.
      if (provider === 'local model' && reason && ['credentials', 'quota', 'billing'].includes(reason))
        reason = status === 429 ? 'rate_limit' : 'request_rejected'
      if (!reason && status === 400) reason = 'request_rejected'
      if (!reason && reasonCode === 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED') {
        reason = entry.budgetCoverageReason === 'price_unavailable'
          ? 'price_unavailable'
          : 'budget_unavailable'
      }
      if (!reason && reasonCode === 'AI_BUDGET_EXCEEDED') reason = 'budget_exhausted'
      if (!reason && typeof status === 'number' && status >= 500 && status <= 599) reason = 'unavailable'
      if (!reason && (status === 408 || ['PROVIDER_TIMEOUT', 'PROVIDER_EGRESS_TIMEOUT', 'ETIMEDOUT',
          'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'OUTLINE_MODEL_TIMEOUT'].includes(code) ||
          reasonCode === 'PROVIDER_TIMEOUT' || entry.name === 'TimeoutError' || entry.name === 'APIConnectionTimeoutError')) reason = 'timeout'
      if (!reason && ['PROVIDER_RATE_LIMITED'].includes(reasonCode)) reason = 'rate_limit'
      if (!reason && ['PROVIDER_BUSY'].includes(reasonCode)) reason = 'unavailable'
      if (!reason && reasonCode === 'PROVIDER_EMPTY_COMPLETION') reason = 'unavailable'
      if (!reason && entry.name === 'ProviderStreamInterruptedError') reason = 'connection'
      if (!reason && (['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
          'UND_ERR_SOCKET', 'PROVIDER_NETWORK'].includes(code) || reasonCode === 'PROVIDER_NETWORK' ||
          entry.name === 'APIConnectionError' || (entry.name === 'TypeError' && entry.message === 'fetch failed'))) reason = 'connection'
      if (!reason && KEY_FAILURE_REASON[reasonCode as ProviderKeyIssueReason]) reason = KEY_FAILURE_REASON[reasonCode as ProviderKeyIssueReason]
      if (reason) return { provider: providerFailureLabel(provider), reason }
    }
    current = entry.cause
  }
  return null
}

/** Localized infrastructure notice shared by the bell and jobs. Codes stay in Details. */
export function describeProviderFailure(failure: ProviderFailure, locale: 'de' | 'en'): { title: string; body: string } {
  const de = locale === 'de'
  if (failure.reason === 'budget_unavailable') {
    return de
      ? {
          title: 'KI-Budget nicht verfügbar',
          body: `${failure.provider} wurde nicht kontaktiert, weil für diese Anfrage kein nutzbares KI-Budget des Arbeitsbereichs verfügbar ist. Bitte das KI-Budget unter Einstellungen → Arbeitsbereich prüfen.`,
        }
      : {
          title: 'AI budget unavailable',
          body: `${failure.provider} was not contacted because no usable workspace AI budget is available for this request. Please check the AI budget under Settings → Workspace.`,
        }
  }
  if (failure.reason === 'price_unavailable') {
    return de
      ? {
          title: 'Modellpreis fehlt',
          body: `${failure.provider} wurde nicht kontaktiert, weil für das gewählte Modell kein Preis hinterlegt ist. Bitte den Modellpreis hinterlegen lassen.`,
        }
      : {
          title: 'Model price missing',
          body: `${failure.provider} was not contacted because no price is configured for the selected model. Please have the model price configured.`,
        }
  }
  if (failure.reason === 'budget_exhausted') {
    return de
      ? {
          title: 'KI-Budget erreicht',
          body: `${failure.provider} wurde nicht kontaktiert, weil das aktuelle KI-Budget des Arbeitsbereichs für diese Anfrage nicht ausreicht. Bitte das KI-Budget unter Einstellungen → Arbeitsbereich prüfen.`,
        }
      : {
          title: 'AI budget reached',
          body: `${failure.provider} was not contacted because the workspace's current AI budget does not cover this request. Please check the AI budget under Settings → Workspace.`,
        }
  }
  const reason: Exclude<ProviderFailure['reason'], 'budget_unavailable' | 'price_unavailable' | 'budget_exhausted'> = failure.reason
  const causes: Record<typeof reason, [string, string]> = {
    unavailable: ['Der Anbieter ist gerade nicht erreichbar.', 'The provider is currently unavailable.'],
    timeout: ['Der Anbieter hat nicht rechtzeitig geantwortet (Zeitüberschreitung).', 'The provider did not answer in time (timeout).'],
    connection: ['Die Verbindung zum Anbieter ist fehlgeschlagen.', 'The connection to the provider failed.'],
    rate_limit: ['Das Anfragelimit des Anbieters ist erreicht.', 'The provider request limit has been reached.'],
    quota: ['Das Kontingent des Anbieter-Schlüssels ist aufgebraucht.', 'The provider key quota has been used up.'],
    billing: ['Die Abrechnung oder das Guthaben beim Anbieter muss geprüft werden.', 'The provider billing or credit needs to be checked.'],
    credentials: ['Der Anbieter hat den Schlüssel abgelehnt.', 'The provider rejected the key.'],
    data_inspection_failed: ['Der Anbieter hat den Inhalt bei seiner Inhaltsprüfung abgelehnt.', 'The provider rejected the content during its content inspection.'],
    request_rejected: ['Der Anbieter hat die Anfrage als fehlerhaft abgelehnt.', 'The provider rejected the request as invalid.'],
  }
  const action = ['quota', 'billing', 'credentials'].includes(reason)
    ? de ? ' Bitte Schlüssel und Guthaben unter Einstellungen → KI prüfen.' : ' Please check the key and credit under Settings → AI.'
    : ['data_inspection_failed', 'request_rejected'].includes(reason)
      ? de ? ' Bitte die Anfrage anpassen. Das gewählte Modell bleibt unverändert.' : ' Please adjust the request. The selected model is unchanged.'
      : de ? ' Bitte gleich noch einmal versuchen.' : ' Please try again shortly.'
  return {
    title: de ? `${failure.provider}: Anbieterproblem` : `${failure.provider}: provider problem`,
    body: `${failure.provider}: ${causes[reason][de ? 0 : 1]}${action}`,
  }
}

/** Shared across retries, models and workloads; recipient and tenant are enforced by storage. */
export function providerOutageDedupeKey(provider: string, at: Date): string {
  return `provider.outage:${providerFailureLabel(provider).toLowerCase()}:${Math.floor(at.getTime() / 900_000)}`
}

/** A credential problem is one episode, independent of retries, models and wall-clock buckets. */
export function providerCredentialIssueDedupeKey(provider: string, credentialId: string | null, reason: unknown): string | null {
  // One notice per problem, model, kind of work and place the text went to.
  const errorClass = String(reason).startsWith('local_model:') ? String(reason).toLowerCase() : ({
    PROVIDER_BILLING_REQUIRED: 'billing', billing: 'billing',
    PROVIDER_QUOTA_EXHAUSTED: 'quota', quota: 'quota',
    PROVIDER_CREDENTIAL_INVALID: 'credentials', credentials: 'credentials',
    AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING: 'missing',
    AI_RUNTIME_MODEL_NOT_CONFIGURED: 'model_missing',
  } as Record<string, string>)[String(reason)]
  return errorClass ? `provider.state:${providerFailureLabel(provider).toLowerCase()}:${credentialId ?? 'missing'}:${errorClass}` : null
}
