import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getCapturedRootManagedRuntimeIdentity } from '../../config/runtimeEnvironment'

/**
 * Temporary diagnostic capture of provider request and response bodies, masking recognized credentials.
 *
 * Files, not database rows (decided 2026-10-12: keep it out of the database, 14 days are
 * enough). Capture writes never change a provider outcome: capture/finish queue work immediately
 * and swallow failures behind one rate-limited warning. The optional read-only request receipt
 * waits for that existing write so callers can reference it without storing the body again.
 *
 * Only body text is accepted by this module. It has no parameter for headers, credentials or a
 * URL, so a caller cannot hand it a key by accident.
 *
 * See docs/progress/provider-payload-file-capture-2026-10-12.md.
 */

/** Day directories older than this many days (UTC, by directory name) are deleted. */
export const PROVIDER_PAYLOAD_RETENTION_DAYS = 14
/** A single body above this size is not written; the meta file records its size instead. */
export const PROVIDER_PAYLOAD_MAX_BODY_BYTES = 20 * 1024 * 1024
export const PROVIDER_PAYLOAD_CAPTURE_VERSION = 1
/** The only runtime environment that writes payload files. The files are not tenant-isolated. */
export const PROVIDER_PAYLOAD_CAPTURE_ENVIRONMENT = 'demo'
export const PROVIDER_PAYLOAD_DEFAULT_BASE_DIR = '/srv/sara/sara-runtime-data/provider-payloads'
/** Optional override of the root directory. It moves the files; it never enables the capture. */
export const PROVIDER_PAYLOAD_DIR_ENV = 'SARA_PROVIDER_PAYLOAD_DIR'
/** An operator can stop the capture without a restart by creating this file in the root. */
export const PROVIDER_PAYLOAD_OFF_SWITCH_FILE = 'CAPTURE_OFF'

const PRUNE_INTERVAL_MS = 60 * 60 * 1000
const OFF_SWITCH_CACHE_MS = 60 * 1000
const WARN_INTERVAL_MS = 10 * 60 * 1000
const DAY_DIRECTORY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const NO_RUN_DIRECTORY = 'no-run'


export interface ProviderPayloadCaptureConfig {
  enabled: boolean
  /** Absolute root directory; null when the capture is disabled. */
  root: string | null
  environment: string | null
}

export interface ProviderPayloadAttemptIdentity {
  attemptId?: string | null
  logicalRequestId?: string | null
  traceId?: string | null
  runId?: string | null
  threadId?: string | null
  tenantId?: string | null
  workload?: string | null
  runtimeKey?: string | null
  lane?: string | null
  /** Which transport captured the call: the gateway dispatcher or the SDK fetch hook. */
  transport?: string | null
  provider?: string | null
  requestedModel?: string | null
  resolvedModel?: string | null
  endpointHost?: string | null
  endpointPath?: string | null
  jobId?: string | null
  toolRound?: number | null
  retryNumber?: number | null
  startedAt?: Date
}

export interface ProviderPayloadCaptureOutcome {
  /** Raw response text exactly as received; omit when no response body was observed. */
  responseBody?: string | null
  /** Decides the response file extension. Detected from the text when omitted. */
  responseIsJson?: boolean
  /** Why no response body is stored, e.g. "stream". */
  responseSkipped?: string | null
  httpStatus?: number | null
  errorClass?: string | null
  errorCode?: string | null
  resolvedModel?: string | null
  endedAt?: Date
}

/** Pointer to the existing canonical body file, available only after its successful write. */
export interface ProviderPayloadStoredRequest {
  requestFile: string
  sha256: string
  bytes: number
}

export interface ProviderPayloadCaptureHandle {
  /** True when this handle writes files. */
  readonly active: boolean
  /** Records the outcome. Returns immediately, never throws, later calls are ignored. */
  finish(outcome: ProviderPayloadCaptureOutcome): void
  /** Resolves when everything queued so far is on disk. Never rejects. Meant for tests. */
  settled(): Promise<void>
  /** Waits for the queued request write; never returns a pointer for omitted/failed captures. */
  requestReceipt(): Promise<ProviderPayloadStoredRequest | null>
}

const INACTIVE_HANDLE: ProviderPayloadCaptureHandle = Object.freeze({
  active: false,
  finish() {},
  settled: () => Promise.resolve(),
  requestReceipt: () => Promise.resolve(null),
})

/**
 * Demo only. The environment name comes from the root-managed runtime identity
 * (`SARA_RUNTIME_ENVIRONMENT`, captured before dotenv), the same value the worker records as
 * `worker_environment`. Any other value, or none, disables the capture.
 */
export function resolveProviderPayloadCaptureConfig(
  source: {
    runtimeEnvironment?: string | undefined
    overrideDir?: string | undefined
  } = {
    runtimeEnvironment: getCapturedRootManagedRuntimeIdentity().runtimeEnvironment,
    overrideDir: process.env[PROVIDER_PAYLOAD_DIR_ENV],
  }
): ProviderPayloadCaptureConfig {
  const environment = source.runtimeEnvironment?.trim() || null
  if (environment !== PROVIDER_PAYLOAD_CAPTURE_ENVIRONMENT) {
    return { enabled: false, root: null, environment }
  }
  const override = source.overrideDir?.trim()
  const root =
    override && path.isAbsolute(override)
      ? path.resolve(override)
      : path.join(PROVIDER_PAYLOAD_DEFAULT_BASE_DIR, environment)
  return { enabled: true, root, environment }
}

let processConfig: ProviderPayloadCaptureConfig | null = null

function defaultConfig(): ProviderPayloadCaptureConfig {
  if (!processConfig) {
    try {
      processConfig = resolveProviderPayloadCaptureConfig()
    } catch {
      processConfig = { enabled: false, root: null, environment: null }
    }
  }
  return processConfig
}

export function isProviderPayloadCaptureEnabled(): boolean {
  return defaultConfig().enabled
}

let lastWarningAt = 0

function warnCaptureFailure(error: unknown, attemptId: string | null): void {
  try {
    const now = Date.now()
    if (now - lastWarningAt < WARN_INTERVAL_MS) return
    lastWarningAt = now
    const code =
      error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : error instanceof Error
          ? error.name
          : 'unknown'
    // Never the message or the payload: an fs error message can quote a path, nothing more, but
    // a fixed vocabulary is cheaper to reason about than a promise about every error text.
    console.warn('[provider-payload-capture] write failed; provider call unaffected', {
      error_code: code,
      attempt_id: attemptId,
    })
  } catch {
    // Logging is best effort too.
  }
}

async function guarded(attemptId: string | null, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    warnCaptureFailure(error, attemptId)
  }
}

function safeSegment(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  if (!cleaned || /^\.+$/.test(cleaned)) return null
  return cleaned
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function utcDay(date: Date): string {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`
}

function utcTime(date: Date): string {
  return `${pad(date.getUTCHours(), 2)}${pad(date.getUTCMinutes(), 2)}${pad(date.getUTCSeconds(), 2)}${pad(date.getUTCMilliseconds(), 3)}`
}

export interface ProviderPayloadCapturePaths {
  directory: string
  baseName: string
  requestFile: string
  metaFile: string
  responseFile(isJson: boolean): string
}

export function providerPayloadCapturePaths(
  root: string,
  identity: Pick<ProviderPayloadAttemptIdentity, 'attemptId' | 'runId'>,
  startedAt: Date
): ProviderPayloadCapturePaths {
  const directory = path.join(
    root,
    utcDay(startedAt),
    safeSegment(identity.runId) ?? NO_RUN_DIRECTORY
  )
  const baseName = `${utcTime(startedAt)}-${safeSegment(identity.attemptId) ?? 'no-attempt'}`
  return {
    directory,
    baseName,
    requestFile: path.join(directory, `${baseName}.request.json`),
    metaFile: path.join(directory, `${baseName}.meta.json`),
    responseFile: (isJson) =>
      path.join(directory, `${baseName}.response.${isJson ? 'json' : 'txt'}`),
  }
}

async function maskRecognizedCredentials(text: string, threadId: string | null): Promise<string> {
  if (!threadId) return text
  const { registeredCredentialsFor } = await import('../../ai-employees/canonical/tools/executor/credentialReference')
  let masked = text
  for (const credential of registeredCredentialsFor(threadId).sort((a, b) => b.length - a.length)) {
    // Bodies are often serialized JSON, in which the value can be escaped.
    const encoded = JSON.stringify(credential).slice(1, -1)
    for (const value of new Set([credential, encoded])) {
      if (value) masked = masked.split(value).join('***')
    }
  }
  return masked
}

function looksLikeJson(text: string): boolean {
  const first = text.trimStart().charAt(0)
  if (first !== '{' && first !== '[') return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/* Plain text on purpose (decided 2026-10-12): a body must open in any editor or `jq` without a tool. */
async function writePlain(file: string, text: string): Promise<void> {
  await writeFile(file, text, { encoding: 'utf8', mode: 0o600 })
}

const offSwitchCache = new Map<string, { checkedAt: number; off: boolean }>()

async function switchedOff(root: string): Promise<boolean> {
  const cached = offSwitchCache.get(root)
  const now = Date.now()
  if (cached && now - cached.checkedAt < OFF_SWITCH_CACHE_MS) return cached.off
  let off = false
  try {
    await stat(path.join(root, PROVIDER_PAYLOAD_OFF_SWITCH_FILE))
    off = true
  } catch {
    off = false
  }
  offSwitchCache.set(root, { checkedAt: now, off })
  return off
}

/**
 * Deletes day directories whose name is older than the retention window. Only entries directly
 * under `root` whose name is a valid `YYYY-MM-DD` date are ever touched.
 */
export async function pruneExpiredProviderPayloadDays(
  root: string,
  now: Date = new Date(),
  retentionDays: number = PROVIDER_PAYLOAD_RETENTION_DAYS
): Promise<string[]> {
  if (!path.isAbsolute(root)) return []
  const cutoff = utcDay(
    new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
        retentionDays * 24 * 60 * 60 * 1000
    )
  )
  const removed: string[] = []
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || !DAY_DIRECTORY_PATTERN.test(entry.name)) continue
    if (Number.isNaN(Date.parse(`${entry.name}T00:00:00Z`))) continue
    if (entry.name >= cutoff) continue
    await rm(path.join(root, entry.name), { recursive: true, force: true })
    removed.push(entry.name)
  }
  return removed
}

const lastPruneAt = new Map<string, number>()

async function pruneOpportunistically(root: string): Promise<void> {
  const now = Date.now()
  const last = lastPruneAt.get(root)
  if (last !== undefined && now - last < PRUNE_INTERVAL_MS) return
  lastPruneAt.set(root, now)
  await pruneExpiredProviderPayloadDays(root, new Date(now))
}

class FileCaptureHandle implements ProviderPayloadCaptureHandle {
  readonly active = true
  private chain: Promise<void>
  private finished = false
  private storedRequest: ProviderPayloadStoredRequest | null = null
  private suppressed = false
  private readonly paths: ProviderPayloadCapturePaths
  private readonly startedAt: Date
  private readonly attemptId: string | null
  private readonly threadId: string | null
  private readonly meta: Record<string, unknown>

  constructor(
    private readonly root: string,
    environment: string | null,
    identity: ProviderPayloadAttemptIdentity,
    requestBody: string
  ) {
    this.startedAt = identity.startedAt ?? new Date()
    this.attemptId = identity.attemptId?.trim() || null
    this.threadId = identity.threadId ?? null
    this.paths = providerPayloadCapturePaths(root, identity, this.startedAt)
    this.meta = {
      capture_version: PROVIDER_PAYLOAD_CAPTURE_VERSION,
      status: 'pending',
      attempt_id: this.attemptId,
      logical_request_id: identity.logicalRequestId ?? null,
      trace_id: identity.traceId ?? null,
      run_id: identity.runId ?? null,
      thread_id: identity.threadId ?? null,
      tenant_id: identity.tenantId ?? null,
      workload: identity.workload ?? null,
      runtime_key: identity.runtimeKey ?? null,
      lane: identity.lane ?? null,
      transport: identity.transport ?? null,
      runtime_environment: environment,
      provider: identity.provider ?? null,
      requested_model: identity.requestedModel ?? null,
      resolved_model: identity.resolvedModel ?? null,
      endpoint_host: identity.endpointHost ?? null,
      endpoint_path: identity.endpointPath ?? null,
      job_id: identity.jobId ?? null,
      tool_round: identity.toolRound ?? null,
      retry_number: identity.retryNumber ?? null,
      started_at: this.startedAt.toISOString(),
      ended_at: null,
      http_status: null,
      error_class: null,
      error_code: null,
      request_bytes: null,
      response_bytes: null,
      request_file: null,
      response_file: null,
    }
    this.chain = guarded(this.attemptId, async () => {
      if (await switchedOff(root)) {
        this.suppressed = true
        return
      }
      await mkdir(this.paths.directory, { recursive: true, mode: 0o700 })
      const maskedRequest = await maskRecognizedCredentials(requestBody, this.threadId)
      if (maskedRequest !== requestBody) this.meta.masked = true
      const requestBytes = Buffer.byteLength(maskedRequest, 'utf8')
      this.meta.request_bytes = requestBytes
      if (requestBytes > PROVIDER_PAYLOAD_MAX_BODY_BYTES) {
        this.markSkipped('request')
      } else {
        await writePlain(this.paths.requestFile, maskedRequest)
        this.storedRequest = { requestFile: this.paths.requestFile,
          sha256: createHash('sha256').update(maskedRequest, 'utf8').digest('hex'), bytes: requestBytes }
        this.meta.request_file = path.basename(this.paths.requestFile)
      }
      await this.writeMeta()
    })
  }

  async requestReceipt(): Promise<ProviderPayloadStoredRequest | null> {
    await this.chain
    return this.storedRequest ? { ...this.storedRequest } : null
  }

  finish(outcome: ProviderPayloadCaptureOutcome): void {
    try {
      if (this.finished) return
      this.finished = true
      this.chain = this.chain.then(() =>
        guarded(this.attemptId, async () => {
          if (this.suppressed) return
          // The request write may have failed before the directory existed.
          await mkdir(this.paths.directory, { recursive: true, mode: 0o700 })
          const body = typeof outcome.responseBody === 'string' ? outcome.responseBody : null
          if (body !== null) {
            const maskedBody = await maskRecognizedCredentials(body, this.threadId)
            if (maskedBody !== body) this.meta.masked = true
            const responseBytes = Buffer.byteLength(maskedBody, 'utf8')
            this.meta.response_bytes = responseBytes
            if (responseBytes > PROVIDER_PAYLOAD_MAX_BODY_BYTES) {
              this.markSkipped('response')
            } else {
              const file = this.paths.responseFile(outcome.responseIsJson ?? looksLikeJson(body))
              await writePlain(file, maskedBody)
              this.meta.response_file = path.basename(file)
            }
          } else if (outcome.responseSkipped) {
            this.meta.response_skipped = outcome.responseSkipped
          }
          const endedAt = outcome.endedAt ?? new Date()
          this.meta.ended_at = endedAt.toISOString()
          this.meta.http_status = outcome.httpStatus ?? null
          this.meta.error_class = outcome.errorClass ?? null
          this.meta.error_code = outcome.errorCode ?? null
          if (outcome.resolvedModel) this.meta.resolved_model = outcome.resolvedModel
          this.meta.status =
            outcome.errorClass || outcome.errorCode
              ? 'error'
              : typeof outcome.httpStatus === 'number' && outcome.httpStatus >= 400
                ? 'http_error'
                : 'completed'
          await this.writeMeta()
          await pruneOpportunistically(this.root)
        })
      )
    } catch (error) {
      warnCaptureFailure(error, this.attemptId)
    }
  }

  settled(): Promise<void> {
    return this.chain
  }

  private markSkipped(part: 'request' | 'response'): void {
    this.meta.skipped = 'too_large'
    const parts = Array.isArray(this.meta.skipped_parts) ? this.meta.skipped_parts : []
    this.meta.skipped_parts = [...parts, part]
    this.meta.max_body_bytes = PROVIDER_PAYLOAD_MAX_BODY_BYTES
  }

  private async writeMeta(): Promise<void> {
    await writeFile(this.paths.metaFile, `${JSON.stringify(this.meta, null, 2)}\n`, {
      mode: 0o600,
    })
  }
}

/**
 * Starts the capture of one physical provider attempt and queues the request write. Call it with
 * the exact body string that is sent. Returns at once; it never throws and never rejects.
 */
export function beginProviderPayloadCapture(
  identity: ProviderPayloadAttemptIdentity,
  requestBody: string,
  options: { config?: ProviderPayloadCaptureConfig } = {}
): ProviderPayloadCaptureHandle {
  try {
    const config = options.config ?? defaultConfig()
    if (!config.enabled || !config.root || !path.isAbsolute(config.root)) return INACTIVE_HANDLE
    if (typeof requestBody !== 'string') return INACTIVE_HANDLE
    return new FileCaptureHandle(config.root, config.environment, identity, requestBody)
  } catch (error) {
    warnCaptureFailure(error, identity?.attemptId ?? null)
    return INACTIVE_HANDLE
  }
}

/** Class and code of a thrown transport error. Never its message. */
export function providerPayloadErrorIdentity(error: unknown): {
  errorClass: string
  errorCode: string | null
} {
  const errorClass = error instanceof Error ? error.name || 'Error' : 'unknown'
  // undici's body TypeError carries the socket code in cause. Retain only that fixed-format
  // identity, never an upstream message/stack, so an interruption can be attributed afterward.
  let current: unknown = error
  let code: string | null = null
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(record.code)) {
      code = record.code
      break
    }
    current = record.cause
  }
  return { errorClass, errorCode: code }
}

/**
 * Records the raw response text from a copy of the response, off the hot path. The caller keeps
 * and consumes the original response. Returns at once and never throws.
 */
export function captureProviderResponseCopy(
  handle: ProviderPayloadCaptureHandle,
  response: Response
): void {
  if (!handle.active) return
  const httpStatus = response.status
  try {
    const copy = response.clone()
    copy
      .text()
      .then(
        (responseBody) => handle.finish({ responseBody, httpStatus }),
        (error) =>
          handle.finish({
            httpStatus,
            ...providerPayloadErrorIdentity(error),
            responseSkipped: 'unreadable',
          })
      )
      .catch(() => {})
  } catch {
    handle.finish({ httpStatus, responseSkipped: 'clone_failed' })
  }
}

/** Test seam: forget the per-process caches (config, off switch, prune and warning timers). */
export function resetProviderPayloadCaptureStateForTests(): void {
  processConfig = null
  lastWarningAt = 0
  offSwitchCache.clear()
  lastPruneAt.clear()
}
