/**
 * Machine-readable result contract for SARA deployment CLIs.
 *
 * A deployment CLI is a generic, self-host-grade administration mechanism: the
 * same command an operator types by hand is the command an automated deployment
 * agent runs unattended. For the agent the output is a contract, not formatting,
 * so it needs three things human output never had to provide:
 *
 *  1. A stable envelope with a versioned schema id, so a consumer can reject a
 *     shape it does not understand instead of pattern-matching prose.
 *  2. An outcome vocabulary that separates "nothing to do" from "done now" and,
 *     crucially, separates *both* from "we do not know". A half-provisioned
 *     tenant is not a success and is not a clean failure either.
 *  3. An exit taxonomy that tells the caller what to *do*: retry, never retry,
 *     resume, or escalate. A single non-zero exit forces the caller to guess,
 *     and guessing after a partially applied mutation is how it gets applied
 *     twice.
 *
 * Conventions here deliberately mirror the governed forward-migration runner
 * (`scripts/db-forward-shared/`): frozen code tables asserted by equality, a
 * secret-scrubbing assertion in front of every write, atomic file publication,
 * and `[command] CODE: message` on stderr with the raw driver text never
 * forwarded.
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'

import { OperationError } from '../utils/errors'

/** Frozen schema id. Consumers assert equality; they never parse it. */
export const DEPLOYMENT_CLI_RESULT_SCHEMA = 'sara.deployment-cli-result.v1'

export const DEPLOYMENT_CLI_MODES = Object.freeze(['plan', 'apply'] as const)
export type DeploymentCliMode = (typeof DEPLOYMENT_CLI_MODES)[number]

/**
 * The outcome vocabulary.
 *
 * `succeeded` and `already_applied` are both exit 0 and are distinguished only
 * here — an idempotent re-run must not look like a fresh mutation.
 * `partial` and `unknown` are the two states that must never be auto-retried:
 * the first has a resumable operation id, the second has nothing anyone can
 * safely assume.
 */
export const DEPLOYMENT_CLI_OUTCOMES = Object.freeze([
  'succeeded',
  'already_applied',
  'partial',
  'refused',
  'failed',
  'unknown',
] as const)
export type DeploymentCliOutcome = (typeof DEPLOYMENT_CLI_OUTCOMES)[number]

/**
 * Exit taxonomy. The point of the split is that caller error, target-state
 * error and infrastructure error demand different responses from an automated
 * caller, and only the caller-error class is safe to "fix and re-run" blindly.
 *
 * Exit 1 is the infrastructure class. It is retry-safe *with a fresh run id and
 * at most two attempts* only when the envelope's `error.retryable` is true; a
 * missing deployment prerequisite is also an infrastructure fault but no number
 * of retries will install it, so the envelope stays the authority on retryability
 * and the exit code stays the authority on the class.
 */
export const DEPLOYMENT_CLI_EXIT_CODES = Object.freeze({
  success: 0,
  infrastructure: 1,
  target_state: 2,
  caller: 3,
  refused: 4,
  partial: 5,
  unknown: 6,
  interrupted: 130,
  terminated: 143,
})

export const DEPLOYMENT_CLI_ERROR_CLASSES = Object.freeze([
  'infrastructure',
  'target_state',
  'caller',
  'refusal',
  'unknown',
] as const)
export type DeploymentCliErrorClass = (typeof DEPLOYMENT_CLI_ERROR_CLASSES)[number]

/**
 * Stable error codes this contract classifies by name.
 *
 * Codes not listed here are classified by HTTP-ish status and by transport
 * shape, so an unmapped product code still lands in a defensible class rather
 * than defaulting to "retry it".
 */
export const DEPLOYMENT_CLI_ERROR_CODES = Object.freeze({
  // caller error: the invocation itself is wrong and re-running it is pointless
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  CONFIRMATION_FAILED: 'CONFIRMATION_FAILED',
  INVALID_PREVIEW: 'INVALID_PREVIEW',
  INVALID_ARGUMENTS: 'INVALID_ARGUMENTS',
  // target-state error: the target is not in the state the command needs
  TENANT_NAME_CONFLICT: 'TENANT_NAME_CONFLICT',
  STALE_PREVIEW: 'STALE_PREVIEW',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  INVALID_STATE: 'INVALID_STATE',
  TENANT_ACTIVATION_CONFLICT: 'TENANT_ACTIVATION_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  // authorization / policy refusal: escalate, never retry
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  INSUFFICIENT_PRIVILEGE: 'INSUFFICIENT_PRIVILEGE',
  OPERATION_DISABLED: 'OPERATION_DISABLED',
  // infrastructure: the deployment could not be driven at all
  BOOTSTRAP_CRYPTO_UNAVAILABLE: 'BOOTSTRAP_CRYPTO_UNAVAILABLE',
  DATABASE_CONNECTION_LOST: 'DATABASE_CONNECTION_LOST',
  DEPLOYMENT_CLI_FAILED: 'DEPLOYMENT_CLI_FAILED',
  // outcome genuinely not determinable from the client side
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
})

const CALLER_ERROR_CODES: ReadonlySet<string> = new Set([
  DEPLOYMENT_CLI_ERROR_CODES.VALIDATION_ERROR,
  DEPLOYMENT_CLI_ERROR_CODES.CONFIRMATION_FAILED,
  DEPLOYMENT_CLI_ERROR_CODES.INVALID_PREVIEW,
  DEPLOYMENT_CLI_ERROR_CODES.INVALID_ARGUMENTS,
])

const TARGET_STATE_ERROR_CODES: ReadonlySet<string> = new Set([
  DEPLOYMENT_CLI_ERROR_CODES.TENANT_NAME_CONFLICT,
  DEPLOYMENT_CLI_ERROR_CODES.STALE_PREVIEW,
  DEPLOYMENT_CLI_ERROR_CODES.IDEMPOTENCY_CONFLICT,
  DEPLOYMENT_CLI_ERROR_CODES.INVALID_STATE,
  DEPLOYMENT_CLI_ERROR_CODES.TENANT_ACTIVATION_CONFLICT,
  DEPLOYMENT_CLI_ERROR_CODES.NOT_FOUND,
  DEPLOYMENT_CLI_ERROR_CODES.CONFLICT,
])

const REFUSAL_ERROR_CODES: ReadonlySet<string> = new Set([
  DEPLOYMENT_CLI_ERROR_CODES.FORBIDDEN,
  DEPLOYMENT_CLI_ERROR_CODES.UNAUTHORIZED,
  DEPLOYMENT_CLI_ERROR_CODES.INSUFFICIENT_PRIVILEGE,
  DEPLOYMENT_CLI_ERROR_CODES.OPERATION_DISABLED,
])

const UNKNOWN_OUTCOME_ERROR_CODES: ReadonlySet<string> = new Set([
  DEPLOYMENT_CLI_ERROR_CODES.DATABASE_CONNECTION_LOST,
  DEPLOYMENT_CLI_ERROR_CODES.OUTCOME_UNKNOWN,
])

/**
 * Infrastructure faults that a retry cannot repair. They stay in the
 * infrastructure class (exit 1) because that is what they are, but the envelope
 * reports `retryable: false` so an agent escalates instead of burning attempts.
 */
const NON_RETRYABLE_INFRASTRUCTURE_CODES: ReadonlySet<string> = new Set([
  DEPLOYMENT_CLI_ERROR_CODES.BOOTSTRAP_CRYPTO_UNAVAILABLE,
])

/** PostgreSQL SQLSTATE 42501 is a policy refusal, not an outage. */
const SQLSTATE_INSUFFICIENT_PRIVILEGE = '42501'
const SQLSTATE_UNIQUE_VIOLATION = '23505'

/**
 * A transport that stopped answering leaves the commit status unknown. Same
 * reasoning as `scripts/db-forward-shared/errors.mjs`: treating it as a failure
 * is exactly what invites the retry that applies a mutation twice.
 */
const CONNECTION_LOSS_PATTERNS: readonly RegExp[] = [
  /Connection terminated unexpectedly/iu,
  /Client has encountered a connection error/iu,
  /server closed the connection unexpectedly/iu,
  /terminating connection due to (?:administrator command|crash)/iu,
  /connection terminated/iu,
  /socket hang up/iu,
]

const CONNECTION_LOSS_SYSTEM_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
])

const CONNECTION_LOSS_SQLSTATES: ReadonlySet<string> = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007', // transaction resolution unknown - literally "we do not know if it committed"
  '40003', // statement completion unknown
  '57P01',
  '57P02',
  '57P03',
])

export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/u
const COMMAND_PATTERN = /^[a-z][a-z0-9:-]{1,63}$/u
const COMMAND_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/u

export interface DeploymentCliStep {
  key: string
  status: string
  message: string | null
  updated_at: string | null
}

export interface DeploymentCliErrorDetail {
  code: string
  message: string
  retryable: boolean
  reconcile_required: boolean
}

export interface DeploymentCliSubject {
  kind: string
  id: string | null
  name: string | null
}

export interface DeploymentCliEnvelope {
  schema: typeof DEPLOYMENT_CLI_RESULT_SCHEMA
  command: string
  command_version: string
  mode: DeploymentCliMode
  outcome: DeploymentCliOutcome
  run_id: string
  idempotency_key: string | null
  correlation_id: string
  target: { system_identifier: string }
  subject: DeploymentCliSubject
  steps: DeploymentCliStep[]
  result: Record<string, unknown>
  error: DeploymentCliErrorDetail | null
  started_at: string
  finished_at: string
}

export interface BuildDeploymentCliEnvelopeInput {
  command: string
  commandVersion: string
  mode: DeploymentCliMode
  outcome: DeploymentCliOutcome
  runId: string
  idempotencyKey?: string | null
  correlationId: string
  systemIdentifier: string
  subject: DeploymentCliSubject
  steps?: DeploymentCliStep[]
  result?: Record<string, unknown>
  error?: DeploymentCliErrorDetail | null
  startedAt: string
  finishedAt: string
}

class DeploymentCliContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeploymentCliContractError'
  }
}

function requireIsoTimestamp(value: string, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new DeploymentCliContractError(`${label} must be an ISO-8601 timestamp`)
  }
  return new Date(value).toISOString()
}

function sqlstateOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * True when the client cannot tell whether the server committed. Not "failed" —
 * unknown.
 */
export function isDeploymentCliConnectionLoss(error: unknown): boolean {
  const code = sqlstateOf(error)
  if (code && (code.startsWith('08') || CONNECTION_LOSS_SQLSTATES.has(code))) return true
  if (code && CONNECTION_LOSS_SYSTEM_CODES.has(code)) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return CONNECTION_LOSS_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * Classify a stable error code into the class that decides the exit code.
 *
 * Unmapped codes fall through to `infrastructure` only when nothing better is
 * known; the caller supplies a status code whenever it has one, because a 4xx
 * product error must never be presented to an agent as a retry-safe outage.
 */
export function classifyDeploymentCliErrorCode(
  code: string,
  statusCode?: number | null
): DeploymentCliErrorClass {
  if (CALLER_ERROR_CODES.has(code)) return 'caller'
  if (TARGET_STATE_ERROR_CODES.has(code)) return 'target_state'
  if (REFUSAL_ERROR_CODES.has(code)) return 'refusal'
  if (UNKNOWN_OUTCOME_ERROR_CODES.has(code)) return 'unknown'
  if (typeof statusCode === 'number') {
    if (statusCode === 401 || statusCode === 403) return 'refusal'
    if (statusCode === 404 || statusCode === 409 || statusCode === 410) return 'target_state'
    if (statusCode >= 400 && statusCode < 500) return 'caller'
  }
  return 'infrastructure'
}

/** The outcome implied by an error class, for commands that failed outright. */
export function deploymentCliOutcomeForErrorClass(
  errorClass: DeploymentCliErrorClass
): DeploymentCliOutcome {
  if (errorClass === 'refusal') return 'refused'
  if (errorClass === 'unknown') return 'unknown'
  return 'failed'
}

/**
 * Convert an arbitrary thrown value into the contract's error detail.
 *
 * Only `OperationError` messages are forwarded verbatim: they are product
 * messages written for operators. Driver and system errors get a fixed message
 * because their text can carry connection strings, host names and absolute
 * paths, which is exactly what the machine output must not publish.
 */
export function toDeploymentCliError(error: unknown): DeploymentCliErrorDetail {
  if (isDeploymentCliConnectionLoss(error)) {
    return {
      code: DEPLOYMENT_CLI_ERROR_CODES.DATABASE_CONNECTION_LOST,
      message: 'database connection lost; the outcome is unknown and requires reconciliation',
      retryable: false,
      reconcile_required: true,
    }
  }

  if (error instanceof OperationError && ERROR_CODE_PATTERN.test(error.code)) {
    const errorClass = classifyDeploymentCliErrorCode(error.code, error.statusCode)
    return {
      code: error.code,
      message: error.message,
      retryable:
        errorClass === 'infrastructure' && !NON_RETRYABLE_INFRASTRUCTURE_CODES.has(error.code),
      reconcile_required: errorClass === 'unknown',
    }
  }

  const sqlstate = sqlstateOf(error)
  if (sqlstate === SQLSTATE_INSUFFICIENT_PRIVILEGE) {
    return {
      code: DEPLOYMENT_CLI_ERROR_CODES.INSUFFICIENT_PRIVILEGE,
      message: 'the deployment role is not permitted to perform this operation',
      retryable: false,
      reconcile_required: false,
    }
  }
  if (sqlstate === SQLSTATE_UNIQUE_VIOLATION) {
    return {
      code: DEPLOYMENT_CLI_ERROR_CODES.CONFLICT,
      message: 'the target already holds a conflicting record',
      retryable: false,
      reconcile_required: false,
    }
  }

  return {
    code: DEPLOYMENT_CLI_ERROR_CODES.DEPLOYMENT_CLI_FAILED,
    message: 'deployment command failed without exposing target details',
    retryable: false,
    reconcile_required: false,
  }
}

/**
 * The single place that turns an envelope into a process exit code.
 *
 * Outcome wins over error class for the states where the *state of the target*
 * is the actionable fact: a partial apply is resumable by operation id no matter
 * which step failed, and an unknown outcome must be reconciled no matter what
 * the client thinks it saw.
 */
export function deploymentCliExitCode(
  envelope: Pick<DeploymentCliEnvelope, 'outcome' | 'error'>
): number {
  switch (envelope.outcome) {
    case 'succeeded':
    case 'already_applied':
      return DEPLOYMENT_CLI_EXIT_CODES.success
    case 'partial':
      return DEPLOYMENT_CLI_EXIT_CODES.partial
    case 'unknown':
      return DEPLOYMENT_CLI_EXIT_CODES.unknown
    case 'refused':
      return DEPLOYMENT_CLI_EXIT_CODES.refused
    case 'failed':
      break
  }
  if (!envelope.error) return DEPLOYMENT_CLI_EXIT_CODES.unknown
  switch (classifyDeploymentCliErrorCode(envelope.error.code)) {
    case 'caller':
      return DEPLOYMENT_CLI_EXIT_CODES.caller
    case 'target_state':
      return DEPLOYMENT_CLI_EXIT_CODES.target_state
    case 'refusal':
      return DEPLOYMENT_CLI_EXIT_CODES.refused
    case 'unknown':
      return DEPLOYMENT_CLI_EXIT_CODES.unknown
    case 'infrastructure':
      return DEPLOYMENT_CLI_EXIT_CODES.infrastructure
  }
}

const FORBIDDEN_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'password',
  'secret',
  'token',
  'preview_token',
  'approval_token',
  'invitation_token',
  'invitation_token_ciphertext',
  'api_key',
  'connection_string',
  'database_url',
  'url',
])

/**
 * Value shapes that must never reach machine output even under an innocent key.
 *
 * The first pattern is the deployment capability-token shape (`base64url.base64url`),
 * which is what a bootstrap preview token looks like; renaming the field must not
 * be enough to smuggle one out.
 */
const FORBIDDEN_ENVELOPE_VALUE_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{32,}/u,
    reason: 'signed capability token',
  },
  {
    pattern: /postgres(?:ql)?:\/\/[^\s"]*:[^\s"@]*@/iu,
    reason: 'connection URL with credentials',
  },
]

/**
 * Refuse to publish an envelope that still carries credential material.
 *
 * Walking the object rather than regexing the serialized JSON keeps the key
 * check exact: `idempotency_key` is a legitimate correlation value and must not
 * be caught by a substring rule that was aimed at `token`.
 */
export function assertNoSecrets(value: unknown, path = 'envelope'): void {
  if (typeof value === 'string') {
    for (const { pattern, reason } of FORBIDDEN_ENVELOPE_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        throw new DeploymentCliContractError(
          `refusing to publish a deployment CLI result containing a ${reason} at ${path}`
        )
      }
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoSecrets(entry, `${path}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_ENVELOPE_KEYS.has(key.toLowerCase())) {
        throw new DeploymentCliContractError(
          `refusing to publish a deployment CLI result containing a credential-shaped key at ${path}.${key}`
        )
      }
      assertNoSecrets(entry, `${path}.${key}`)
    }
  }
}

/**
 * Build the envelope. Every field is validated here rather than at the call
 * sites, so a command cannot emit a shape that claims to be
 * `sara.deployment-cli-result.v1` without being one.
 */
export function buildDeploymentCliEnvelope(
  input: BuildDeploymentCliEnvelopeInput
): DeploymentCliEnvelope {
  if (!COMMAND_PATTERN.test(input.command)) {
    throw new DeploymentCliContractError('command must be a bounded lowercase command identifier')
  }
  if (!COMMAND_VERSION_PATTERN.test(input.commandVersion)) {
    throw new DeploymentCliContractError('command_version must be a three-part version')
  }
  if (!DEPLOYMENT_CLI_MODES.includes(input.mode)) {
    throw new DeploymentCliContractError('mode must be plan or apply')
  }
  if (!DEPLOYMENT_CLI_OUTCOMES.includes(input.outcome)) {
    throw new DeploymentCliContractError('outcome is not part of the frozen vocabulary')
  }
  if (!input.runId || !input.correlationId) {
    throw new DeploymentCliContractError('run_id and correlation_id are required')
  }
  if (input.error && !ERROR_CODE_PATTERN.test(input.error.code)) {
    throw new DeploymentCliContractError('error.code must be a stable upper-case machine code')
  }
  if (input.outcome === 'succeeded' || input.outcome === 'already_applied') {
    if (input.error) {
      throw new DeploymentCliContractError('a successful outcome must not carry an error')
    }
  } else if (!input.error) {
    throw new DeploymentCliContractError(`outcome ${input.outcome} must carry an error`)
  }

  const envelope: DeploymentCliEnvelope = {
    schema: DEPLOYMENT_CLI_RESULT_SCHEMA,
    command: input.command,
    command_version: input.commandVersion,
    mode: input.mode,
    outcome: input.outcome,
    run_id: input.runId,
    idempotency_key: input.idempotencyKey ?? null,
    correlation_id: input.correlationId,
    target: { system_identifier: input.systemIdentifier },
    subject: {
      kind: input.subject.kind,
      id: input.subject.id ?? null,
      name: input.subject.name ?? null,
    },
    steps: (input.steps ?? []).map((step) => ({
      key: step.key,
      status: step.status,
      message: step.message ?? null,
      updated_at: step.updated_at ?? null,
    })),
    result: input.result ?? {},
    error: input.error ?? null,
    started_at: requireIsoTimestamp(input.startedAt, 'started_at'),
    finished_at: requireIsoTimestamp(input.finishedAt, 'finished_at'),
  }
  assertNoSecrets(envelope)
  return envelope
}

/** One line of JSON, scrubbed again immediately before it is emitted. */
export function serializeDeploymentCliEnvelope(envelope: DeploymentCliEnvelope): string {
  assertNoSecrets(envelope)
  return `${JSON.stringify(envelope)}\n`
}

/**
 * Publish the envelope to a file atomically, then read it back.
 *
 * The file is the authoritative copy: stdout can be truncated by a pipe, a
 * terminal, or a supervisor, and a deployment agent that reads a half-written
 * result is worse off than one that reads none.
 */
export function writeDeploymentCliEnvelopeFile(
  path: string,
  envelope: DeploymentCliEnvelope
): void {
  const contents = serializeDeploymentCliEnvelope(envelope)
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  const temporary = `${path}.tmp`
  const fileDescriptor = openSync(temporary, 'w', 0o600)
  try {
    let written = 0
    const buffer = Buffer.from(contents, 'utf8')
    while (written < buffer.length) {
      written += writeSync(fileDescriptor, buffer, written, buffer.length - written)
    }
    fsyncSync(fileDescriptor)
  } finally {
    closeSync(fileDescriptor)
  }
  renameSync(temporary, path)
  if (readFileSync(path, 'utf8') !== contents) {
    throw new DeploymentCliContractError(
      'published deployment CLI result differs from the bytes that were written'
    )
  }
}

/**
 * The single stderr line for a failed command: `[command] CODE: message`.
 *
 * The code is re-validated here because an unvalidated code in an operator log
 * is indistinguishable from prose, and a Node stack trace — the previous
 * behaviour — publishes absolute repository paths for no diagnostic gain.
 */
export function formatDeploymentCliErrorLine(
  command: string,
  error: Pick<DeploymentCliErrorDetail, 'code' | 'message'>
): string {
  const code = ERROR_CODE_PATTERN.test(error.code)
    ? error.code
    : DEPLOYMENT_CLI_ERROR_CODES.DEPLOYMENT_CLI_FAILED
  const message = error.message.replace(/\s+/gu, ' ').trim().slice(0, 500)
  return `[${command}] ${code}: ${message}\n`
}

/** Stable digest helper for callers that want to bind a result to its inputs. */
export function deploymentCliDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
