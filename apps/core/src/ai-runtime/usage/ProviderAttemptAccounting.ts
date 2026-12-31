import type { ProviderClientDispatcherDependencies } from '../gateway/ProviderClientDispatcher'
import { redactProviderErrorMessage } from './providerErrorMessage'
import { createHash, randomUUID } from 'node:crypto'
import { getProviderBudgetSource } from './budget/ProviderBudgetSourceContext'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { isAIProviderBudgetRequired } from '../../config/env-loader'
import { getCapturedRootManagedRuntimeIdentity } from '../../config/runtimeEnvironment'
import { beginLogolyticsTurnPhase } from '../../observability/logolytics'
import {
  AIBudgetReservationService,
  isAICostBudgetKey,
  AIBudgetExceededError,
  aiBudgetResumeAt,
  createAIBudgetProviderNotDeliveredProof,
  type AIBudgetProviderNotDeliveredProof,
  type AIBudgetReservationBoundary,
  type AIBudgetReservationDecision,
  isAIBudgetEnforcementDenied,
  isKnownZeroCostReservation,
} from './budget'
import {
  classifyProviderKeyIssue,
  readProviderFailure,
  emitProviderFailure,
  type ProviderFailureDetail,
  type ProviderFailureObservation,
} from './providerKeyIssue'
import { neverConnected } from './neverConnected'
import {
  KyselyProviderAttemptLedger,
  parseProviderUsage,
  safeProviderIdentifier,
  type ProviderAttemptLedger,
  type ProviderAttemptTerminalStatus,
} from './providerAttempt'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PROVIDER_BUDGET_ADMISSION_ISSUER = Symbol('provider-budget-egress-admission-issuer')

export interface ProviderEgressRuntimeIdentity {
  runtimeEnvironment?: string
  processName?: string
}

function normalizedRuntimeIdentity(identity: ProviderEgressRuntimeIdentity) {
  return {
    runtimeEnvironment: identity.runtimeEnvironment?.trim().toLowerCase() ?? '',
    processName: identity.processName?.trim().toLowerCase() ?? '',
  }
}

function isUtcDailyReservation(row: AIBudgetReservationDecision['reservations'][number]): boolean {
  const start = row.periodStart
  const end = row.periodEnd
  const startMs = start.getTime()
  const endMs = end.getTime()
  return (
    Number.isFinite(startMs) &&
    Number.isFinite(endMs) &&
    start.getUTCHours() === 0 &&
    start.getUTCMinutes() === 0 &&
    start.getUTCSeconds() === 0 &&
    start.getUTCMilliseconds() === 0 &&
    endMs - startMs === 24 * 60 * 60 * 1000
  )
}

/** Selects the active enforced daily USD policy even when this request's price is unknown. */
export function hasEnforcedDailyProviderBudget(decision: AIBudgetReservationDecision): boolean {
  return (
    decision.configured &&
    decision.enforcementActive &&
    decision.mode === 'enforce' &&
    decision.reservations.some(
      (row) =>
        isAICostBudgetKey(row.budgetKey) &&
        row.currency === 'USD' &&
        row.policyMode === 'enforce' &&
        isUtcDailyReservation(row)
    )
  )
}

/** A hard deny for unknown-cost chat is allowed only when already-known daily spend hit the cap. */
export function hasExceededEnforcedDailyProviderBudgetByKnownSpend(
  decision: AIBudgetReservationDecision
): boolean {
  return (
    hasEnforcedDailyProviderBudget(decision) &&
    decision.reservations.some(
      (row) =>
        isAICostBudgetKey(row.budgetKey) &&
        row.currency === 'USD' &&
        row.policyMode === 'enforce' &&
        isUtcDailyReservation(row) &&
        row.currentKnownLiabilityMicros >= row.limitMicros &&
        // A call that is itself known to cost nothing is not withheld for what others spent.
        !isKnownZeroCostReservation(row)
    )
  )
}

/** Selects the canonical enforced daily policy only when its current reservation is priced. */
export function hasCompleteEnforcedDailyProviderBudget(
  decision: AIBudgetReservationDecision
): boolean {
  return (
    hasEnforcedDailyProviderBudget(decision) &&
    (decision.quality === 'complete' || decision.quality === 'partial') &&
    !decision.wouldBlock &&
    decision.reservations.some(
      (row) =>
        isAICostBudgetKey(row.budgetKey) &&
        row.currency === 'USD' &&
        row.policyMode === 'enforce' &&
        row.estimateQuality === 'known' &&
        row.estimateAmountMicros !== null &&
        (row.decisionQuality === 'complete' || row.decisionQuality === 'partial') &&
        !row.wouldBlock &&
        isUtcDailyReservation(row)
    )
  )
}

/**
 * Issues the same one-use tenant/runtime-bound transport permit for interactive and background
 * egress when an active daily policy exists but price coverage is unknown. The reservation remains
 * recorded as unknown liability; callers must enforce the known-spend cap before requesting this
 * permit.
 */
export function issueUnknownCoverageEgressAdmission(input: {
  decision: AIBudgetReservationDecision
  tenantId: string
  attemptId: string
  runtimeIdentity: ProviderEgressRuntimeIdentity
}): ProviderBudgetEgressAdmission | undefined {
  const tenantId = input.tenantId.trim()
  const attemptId = input.attemptId.trim()
  const runtimeIdentity = normalizedRuntimeIdentity(input.runtimeIdentity)
  if (
    !hasEnforcedDailyProviderBudget(input.decision) ||
    (input.decision.quality !== 'partial' && input.decision.quality !== 'unknown') ||
    hasExceededEnforcedDailyProviderBudgetByKnownSpend(input.decision) ||
    !tenantId ||
    !UUID_PATTERN.test(attemptId) ||
    !runtimeIdentity.runtimeEnvironment ||
    !runtimeIdentity.processName
  ) {
    return undefined
  }
  return new ProviderBudgetEgressAdmission(
    PROVIDER_BUDGET_ADMISSION_ISSUER,
    tenantId,
    attemptId,
    runtimeIdentity
  )
}

/**
 * Opaque one-use proof that this physical attempt has a priced reservation under an active
 * tenant-owned daily USD policy, with retained liabilities included in the cap calculation.
 */
export class ProviderBudgetEgressAdmission {
  readonly #issuer: symbol
  #consumed = false
  readonly runtimeIdentity: Readonly<ProviderEgressRuntimeIdentity>

  constructor(
    issuer: symbol,
    readonly tenantId: string,
    readonly attemptId: string,
    runtimeIdentity: ProviderEgressRuntimeIdentity
  ) {
    if (issuer !== PROVIDER_BUDGET_ADMISSION_ISSUER) {
      throw new Error(
        'Provider budget egress admission can only be issued after a valid reservation.'
      )
    }
    this.#issuer = issuer
    this.runtimeIdentity = Object.freeze(normalizedRuntimeIdentity(runtimeIdentity))
    Object.freeze(this)
  }

  consume(
    tenantId: string | undefined,
    attemptId: string | undefined,
    runtimeIdentity: ProviderEgressRuntimeIdentity
  ): boolean {
    const expected = normalizedRuntimeIdentity(this.runtimeIdentity)
    const actual = normalizedRuntimeIdentity(runtimeIdentity)
    if (
      this.#issuer !== PROVIDER_BUDGET_ADMISSION_ISSUER ||
      this.#consumed ||
      !expected.runtimeEnvironment ||
      !expected.processName ||
      this.tenantId !== tenantId ||
      this.attemptId !== attemptId ||
      expected.runtimeEnvironment !== actual.runtimeEnvironment ||
      expected.processName !== actual.processName
    ) {
      return false
    }
    this.#consumed = true
    return true
  }
}

export function issueProviderBudgetEgressAdmission(input: {
  decision: AIBudgetReservationDecision
  tenantId: string
  attemptId: string
  runtimeIdentity: ProviderEgressRuntimeIdentity
}): ProviderBudgetEgressAdmission | undefined {
  const tenantId = input.tenantId.trim()
  const attemptId = input.attemptId.trim()
  const runtimeIdentity = normalizedRuntimeIdentity(input.runtimeIdentity)
  if (
    !tenantId ||
    !UUID_PATTERN.test(attemptId) ||
    !runtimeIdentity.runtimeEnvironment ||
    !runtimeIdentity.processName ||
    !hasCompleteEnforcedDailyProviderBudget(input.decision)
  ) {
    return undefined
  }
  return new ProviderBudgetEgressAdmission(
    PROVIDER_BUDGET_ADMISSION_ISSUER,
    tenantId,
    attemptId,
    runtimeIdentity
  )
}

function boundedIdentifier(value: string | null | undefined, fallback: string, max = 200): string {
  const safe = safeProviderIdentifier(value, max)
  return safe || fallback
}

function optionalUuid(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed && UUID_PATTERN.test(trimmed) ? trimmed : null
}

function endpointFingerprint(rawUrl: string): string {
  const url = new URL(rawUrl)
  const port =
    url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '')
  const canonical = `${url.protocol}//${url.hostname.toLowerCase()}:${port}${url.pathname}`
  return createHash('sha256').update(canonical).digest('hex')
}

function responseRequestId(response: Response | undefined): string | null {
  if (!response) return null
  for (const name of ['x-request-id', 'request-id', 'openai-request-id']) {
    const value = safeProviderIdentifier(response.headers.get(name), 200)
    if (value) return value
  }
  return null
}

function classify(error: unknown): {
  status: ProviderAttemptTerminalStatus
  errorClass: string
  errorCode: string
  httpStatus: number | null
} {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null
  const name = safeProviderIdentifier(record?.name, 100) || 'Error'
  const code = safeProviderIdentifier(record?.code, 100)
  const httpStatus =
    typeof record?.httpStatus === 'number' && record.httpStatus >= 100 && record.httpStatus <= 599
      ? record.httpStatus
      : null

  if (name === 'AbortError' || name === 'TimeoutError' || code === 'PROVIDER_TIMEOUT') {
    return { status: 'timed_out', errorClass: name, errorCode: 'PROVIDER_TIMEOUT', httpStatus }
  }
  if (code === 'PROVIDER_CANCELLED') {
    return { status: 'cancelled', errorClass: name, errorCode: code, httpStatus }
  }
  if (code === 'PROVIDER_CANCELLED_BEFORE_TRANSPORT') {
    return { status: 'cancelled', errorClass: name, errorCode: code, httpStatus: null }
  }
  if (code === 'PROVIDER_TRANSPORT_NOT_STARTED') {
    return { status: 'failed', errorClass: name, errorCode: code, httpStatus: null }
  }
  if (httpStatus !== null || code?.startsWith('PROVIDER_')) {
    return {
      status: 'failed',
      errorClass: name,
      errorCode: code || 'PROVIDER_HTTP_ERROR',
      httpStatus,
    }
  }
  return {
    status: 'unknown',
    errorClass: name,
    errorCode: code || 'PROVIDER_DELIVERY_UNKNOWN',
    httpStatus,
  }
}

/**
 * A provider failure that delivered no completion: an HTTP 4xx (except 408)/5xx error response, or a timeout
 * with no HTTP response. Usage is never recorded on the failed path, so the database authority
 * re-checks the persisted outcome (no tokens, no priced cost event) before it releases anything.
 */
function providerFailureNoDeliveryProof(
  failure: ReturnType<typeof classify>
): AIBudgetProviderNotDeliveredProof | null {
  if (
    failure.status === 'failed' &&
    failure.httpStatus !== null &&
    (failure.httpStatus >= 400 && failure.httpStatus <= 599 && failure.httpStatus !== 408)
  ) {
    return createAIBudgetProviderNotDeliveredProof('provider_error_no_usage')
  }
  if (
    (failure.status === 'timed_out' || failure.status === 'failed') &&
    failure.httpStatus === null &&
    (failure.errorCode === 'PROVIDER_TIMEOUT' || failure.errorCode === 'PROVIDER_EGRESS_TIMEOUT')
  ) {
    return createAIBudgetProviderNotDeliveredProof('provider_timeout_no_response')
  }
  return null
}

export class AccountedProviderCallError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus?: number,
    /**
     * What the provider said about the failure, when the caller read it. Used only to tell a
     * key problem (quota, billing, rejected key) from an ordinary failure; never persisted raw.
     */
    public readonly providerDetail?: ProviderFailureDetail
  ) {
    super(message)
    this.name = 'AccountedProviderCallError'
  }
}

/**
 * Carries an observed provider HTTP response through accounting without
 * replacing the SDK's own response parsing and error contract. The transport
 * catches only this exact subtype after the failed attempt is persisted and
 * returns the original response to the SDK.
 */
export class AccountedProviderHttpResponseError extends AccountedProviderCallError {
  constructor(public readonly response: Response, detail?: ProviderFailureDetail) {
    super(
      'PROVIDER_HTTP_ERROR',
      `Provider request failed with HTTP ${response.status}.`,
      response.status,
      detail
    )
    this.name = 'AccountedProviderHttpResponseError'
  }
}

/**
 * Narrow failure type for errors classified before provider transport starts.
 * Its private constructor prevents ordinary provider/HTTP errors from claiming
 * no delivery merely by supplying a reason string.
 */
export class ProviderRequestNotSentError extends Error {
  private constructor(
    public readonly code: 'PROVIDER_TRANSPORT_NOT_STARTED' | 'PROVIDER_CANCELLED_BEFORE_TRANSPORT',
    message: string,
    public readonly budgetProof: AIBudgetProviderNotDeliveredProof
  ) {
    super(message)
    this.name = 'ProviderRequestNotSentError'
  }

  static transportNotStarted(message: string): ProviderRequestNotSentError {
    return new ProviderRequestNotSentError(
      'PROVIDER_TRANSPORT_NOT_STARTED',
      message,
      createAIBudgetProviderNotDeliveredProof('transport_not_started')
    )
  }

  static cancelledBeforeTransport(message: string): ProviderRequestNotSentError {
    return new ProviderRequestNotSentError(
      'PROVIDER_CANCELLED_BEFORE_TRANSPORT',
      message,
      createAIBudgetProviderNotDeliveredProof('cancelled_before_transport')
    )
  }
}

export interface AccountedProviderExecutionResult<T> {
  value: T
  response?: Response
  providerRequestId?: string | null
  httpStatus?: number | null
  usagePayload?: unknown
  reportedModel?: string | null
  deferredTerminal?: boolean
}

export interface AccountedProviderExecutionLifecycle {
  attemptId: string
  tenantId: string
  providerBudgetAdmission?: ProviderBudgetEgressAdmission
  completeStream(input: {
    response?: Response
    usagePayload?: unknown
    reportedModel?: string | null
  }): Promise<void>
  failStream(error: unknown): Promise<void>
  cancelStream(reason?: unknown): Promise<void>
}

export interface AccountedProviderAttemptInput {
  tenantId: string
  actorUserId?: string | null
  servicePrincipal: string
  logicalRequestId?: string | null
  idempotencyKey?: string | null
  jobId?: string | null
  batchItemId?: string | null
  /** Exact server-owned source, including chat embeddings outside the model gateway. */
  messageId?: string | null
  threadId?: string | null
  runId?: string | null
  workload: string
  runtimeKey: string
  lane: string
  provider: string
  model: string
  credentialId?: string | null
  protocol: string
  endpoint: string
  itemCount?: number
  requestCount?: number
  timeoutMs: number
  reservationEstimate?: {
    sku: string
    unit: string
    quantity: bigint | null
    complete: boolean
  }
  streamRequested?: boolean
}

function isHumanInteractiveChatTitle(input: AccountedProviderAttemptInput): boolean {
  return (
    input.workload === 'chat.title' &&
    input.runtimeKey === 'chat.title' &&
    input.lane === 'chat' &&
    optionalUuid(input.actorUserId) !== null &&
    !input.jobId?.trim() &&
    !input.batchItemId?.trim()
  )
}

export interface AccountedProviderExecution<T> extends AccountedProviderAttemptInput {
  /** The call goes to a released model on the operator's own server. */
  localModel?: ProviderFailureObservation['localModel']
  execute(
    lifecycle: AccountedProviderExecutionLifecycle
  ): Promise<AccountedProviderExecutionResult<T>>
}

export interface AccountedDeferredProviderAttempt extends AccountedProviderAttemptInput {
  attemptId: string
  startedAt: Date
}

export interface AccountedDeferredProviderAttemptHandle {
  attemptId: string
  tenantId: string
  providerBudgetAdmission?: ProviderBudgetEgressAdmission
  startedAt: Date
  itemCount: bigint | null
  requestCount: bigint | null
  streamRequested: boolean
}

/** Existing accounting ownership handed to the canonical dispatcher, never nested around it. */
export interface ProviderAttemptDispatcherAccounting {
  primaryAttemptId: string
  dependencies: Pick<ProviderClientDispatcherDependencies,
    'ledger' | 'budget' | 'now' | 'newAttemptId' | 'budgetRequired' | 'runtimeIdentity'>
}

/**
 * Accounts exactly one physical provider call. Start persistence is fail-closed
 * before egress; a terminal-write failure is surfaced and remains detectable as
 * a missing outcome. No prompt, response, reasoning text, URL, or secret is stored.
 */
export class ProviderAttemptAccounting {
  private readonly ledger: ProviderAttemptLedger
  private readonly budget: AIBudgetReservationBoundary
  private readonly now: () => Date
  private readonly newAttemptId: () => string

  constructor(
    db: Kysely<Database>,
    dependencies: {
      ledger?: ProviderAttemptLedger
      budget?: AIBudgetReservationBoundary
      now?: () => Date
      newAttemptId?: () => string
      budgetRequired?: () => boolean
      runtimeIdentity?: () => ProviderEgressRuntimeIdentity
    } = {}
  ) {
    this.ledger = dependencies.ledger ?? new KyselyProviderAttemptLedger(db)
    this.budget = dependencies.budget ?? new AIBudgetReservationService(db)
    this.now = dependencies.now ?? (() => new Date())
    this.newAttemptId = dependencies.newAttemptId ?? randomUUID
    this.budgetRequired = dependencies.budgetRequired ?? isAIProviderBudgetRequired
    this.runtimeIdentity = dependencies.runtimeIdentity ?? getCapturedRootManagedRuntimeIdentity
  }

  private readonly budgetRequired: () => boolean
  private readonly runtimeIdentity: () => ProviderEgressRuntimeIdentity

  /** Preserve the caller's database/budget owner and stable primary admission identity.
   * Each retry/fallback is a different physical call with a deterministic UUID in that chain.
   * The dispatcher still derives its own canonical retry/fallback idempotency keys.
   */
  createDispatcherAccounting(): ProviderAttemptDispatcherAccounting {
    const primaryAttemptId = this.newAttemptId()
    let sequence = 0
    return { primaryAttemptId, dependencies: {
      ledger: this.ledger, budget: this.budget, now: this.now,
      budgetRequired: this.budgetRequired, runtimeIdentity: this.runtimeIdentity,
      newAttemptId: () => {
        const physicalSequence = sequence++
        if (physicalSequence === 0) return primaryAttemptId
        const digest = createHash('sha256')
          .update(`provider-attempt:${primaryAttemptId}:${physicalSequence}`).digest('hex')
        return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
      },
    } }
  }

  async openDeferred(
    input: AccountedDeferredProviderAttempt
  ): Promise<AccountedDeferredProviderAttemptHandle> {
    return this.openAttempt(input, {
      attemptId: input.attemptId,
      startedAt: input.startedAt,
      allowDuplicate: true,
      requireEgressAdmission: false,
    })
  }

  async completeDeferred(
    handle: AccountedDeferredProviderAttemptHandle,
    terminal: Omit<AccountedProviderExecutionResult<void>, 'value' | 'deferredTerminal'>
  ): Promise<void> {
    await this.finishSuccessfulAttempt({
      ...handle,
      streamCompleted: handle.streamRequested ? true : null,
      result: { value: undefined, ...terminal },
    })
  }

  async failDeferred(
    handle: AccountedDeferredProviderAttemptHandle,
    error: unknown,
    evidence: {
      providerRequestId?: string | null
      providerErrorType?: string | null
      providerErrorCode?: string | null
    } = {}
  ): Promise<void> {
    await this.finishFailedAttempt({
      attemptId: handle.attemptId,
      tenantId: handle.tenantId,
      startedAt: handle.startedAt,
      requestCount: handle.requestCount,
      streamCompleted: handle.streamRequested ? false : null,
      error,
      ...evidence,
    })
  }

  async execute<T>(input: AccountedProviderExecution<T>): Promise<T> {
    const handle = await this.openAttempt(input, {
      allowDuplicate: false,
      requireEgressAdmission: true,
    })
    const { attemptId, tenantId, startedAt, itemCount, requestCount, providerBudgetAdmission } =
      handle

    let endModelPhase: ReturnType<typeof beginLogolyticsTurnPhase>
    const finishModelPhase = (): void => {
      const end = endModelPhase
      endModelPhase = undefined
      end?.()
    }
    let terminalPromise: Promise<void> | null = null
    const once = (operation: () => Promise<void>): Promise<void> => {
      finishModelPhase()
      terminalPromise ??= operation()
      return terminalPromise
    }
    const lifecycle: AccountedProviderExecutionLifecycle = {
      attemptId,
      tenantId,
      providerBudgetAdmission,
      completeStream: (terminal) =>
        once(() =>
          this.finishSuccessfulAttempt({
            attemptId,
            tenantId,
            startedAt,
            itemCount,
            requestCount,
            streamCompleted: true,
            result: { value: undefined, ...terminal },
          })
        ),
      failStream: (error) =>
        once(() =>
          this.finishFailedAttempt({
            attemptId,
            tenantId,
            startedAt,
            requestCount,
            streamCompleted: false,
            error,
          })
        ),
      cancelStream: (reason) =>
        once(() =>
          this.finishFailedAttempt({
            attemptId,
            tenantId,
            startedAt,
            requestCount,
            streamCompleted: false,
            error: new AccountedProviderCallError(
              'PROVIDER_CANCELLED',
              reason instanceof Error ? reason.message : 'Provider stream was cancelled.'
            ),
          })
        ),
    }

    let result: AccountedProviderExecutionResult<T>
    try {
      // Start after admission. Deferred streaming calls keep this interval open until their
      // existing terminal callback, before terminal ledger persistence begins.
      endModelPhase = beginLogolyticsTurnPhase('model')
      let waitsForStream = false
      try {
        result = await input.execute(lifecycle)
        waitsForStream = input.streamRequested === true && result.deferredTerminal === true
      } finally {
        if (!waitsForStream) finishModelPhase()
      }
    } catch (error) {
      await once(() =>
        this.finishFailedAttempt({
          attemptId,
          tenantId,
          startedAt,
          requestCount,
          streamCompleted: input.streamRequested === true ? false : null,
          error: neverConnected(error)
            ? ProviderRequestNotSentError.transportNotStarted('The provider could not be reached. Nothing was sent.') : error,
        })
      )
      // After the outcome is persisted: lets the process tell a person when the failure is the
      // key's (quota, billing, rejected). It cannot throw and does not alter the error.
      await emitProviderFailure({
        tenantId,
        actorUserId: optionalUuid(input.actorUserId),
        provider: input.provider,
        model: input.model,
        credentialId: optionalUuid(input.credentialId),
        workload: input.workload,
        ...(input.localModel ? { localModel: input.localModel } : {}),
        error,
      })
      throw error
    }

    if (result.deferredTerminal) {
      if (input.streamRequested !== true) {
        throw new Error('Deferred provider terminal accounting requires a streaming request')
      }
      return result.value
    }

    await once(() =>
      this.finishSuccessfulAttempt({
        attemptId,
        tenantId,
        startedAt,
        itemCount,
        requestCount,
        streamCompleted: input.streamRequested === true ? false : null,
        result,
      })
    )
    return result.value
  }

  private async openAttempt(
    input: AccountedProviderAttemptInput,
    options: {
      attemptId?: string
      startedAt?: Date
      allowDuplicate: boolean
      requireEgressAdmission: boolean
    }
  ): Promise<AccountedDeferredProviderAttemptHandle> {
    const tenantId = input.tenantId?.trim()
    if (!tenantId) throw new Error('Provider accounting requires explicit tenant context')

    const attemptId = options.attemptId?.trim() || this.newAttemptId()
    if (!UUID_PATTERN.test(attemptId)) throw new Error('Provider attempt ID must be a UUID')
    const startedAt = options.startedAt ?? this.now()
    if (!Number.isFinite(startedAt.getTime())) throw new Error('Provider attempt clock is invalid')
    const source = getProviderBudgetSource(tenantId)
    const start = await this.ledger.start({
      attemptId,
      idempotencyKey: boundedIdentifier(input.idempotencyKey, attemptId),
      tenantId,
      actorKind: optionalUuid(input.actorUserId) ? 'user' : 'service',
      actorUserId: optionalUuid(input.actorUserId),
      servicePrincipal: boundedIdentifier(input.servicePrincipal, 'core'),
      logicalRequestId:
        safeProviderIdentifier(input.logicalRequestId, input.logicalRequestId?.length) ?? attemptId,
      jobId: safeProviderIdentifier(input.jobId, 200),
      batchItemId: safeProviderIdentifier(input.batchItemId, 200),
      messageId: optionalUuid(source?.messageId ?? input.messageId),
      threadId: optionalUuid(source?.threadId ?? input.threadId),
      runId: optionalUuid(source?.runId ?? input.runId),
      runAttributionOnly: true,
      retryNumber: 0,
      workload: boundedIdentifier(input.workload, 'unknown'),
      runtimeKey: boundedIdentifier(input.runtimeKey, 'unknown'),
      lane: boundedIdentifier(input.lane, 'embedding', 100),
      provider: boundedIdentifier(input.provider, 'unknown', 100),
      resolvedProvider: boundedIdentifier(input.provider, 'unknown', 100),
      requestedModel: boundedIdentifier(input.model, 'unknown'),
      resolvedModel: boundedIdentifier(input.model, 'unknown'),
      credentialId: optionalUuid(input.credentialId),
      protocol: boundedIdentifier(input.protocol, 'unknown', 100),
      endpointFingerprint: endpointFingerprint(input.endpoint),
      streamRequested: input.streamRequested === true,
      startedAt,
      deadlineAt: new Date(startedAt.getTime() + Math.max(1, input.timeoutMs)),
    })

    if (start.duplicate && !options.allowDuplicate) {
      throw new AccountedProviderCallError(
        'PROVIDER_ATTEMPT_DUPLICATE',
        'Duplicate provider attempt; outbound request was not sent.'
      )
    }

    const effectiveStartedAt = start.startedAt ?? startedAt

    const itemCount =
      Number.isSafeInteger(input.itemCount) && (input.itemCount ?? 0) >= 0
        ? BigInt(input.itemCount as number)
        : null
    const requestCount =
      Number.isSafeInteger(input.requestCount) && (input.requestCount ?? 0) >= 0
        ? BigInt(input.requestCount as number)
        : null
    let budgetDecision
    try {
      budgetDecision = await this.budget.reserve({
        tenantId,
        attemptId: start.attemptId,
        idempotencyKey: `${start.attemptId}.budget.reserve`,
        estimate:
          input.reservationEstimate ??
          (itemCount === null
            ? { sku: 'usage_total', unit: 'unit', quantity: null, complete: false }
            : { sku: 'item_count', unit: 'item', quantity: itemCount, complete: true }),
        reservedAt: effectiveStartedAt,
      })
    } catch (reservationError) {
      const endedAt = this.now()
      try {
        await this.ledger.finish({
          attemptId: start.attemptId,
          tenantId,
          terminalStatus: 'failed',
          endedAt,
          latencyMs: Math.max(0, endedAt.getTime() - effectiveStartedAt.getTime()),
          streamCompleted: input.streamRequested === true ? false : null,
          usageQuality: 'unknown',
          errorClass: 'BudgetReservationError',
          errorCode: 'AI_BUDGET_RESERVATION_FAILED',
        })
      } catch (ledgerError) {
        throw new AggregateError(
          [reservationError, ledgerError],
          'Budget reservation and terminal ledger persistence failed'
        )
      }
      throw reservationError
    }

    const requiredProviderBudget = options.requireEgressAdmission && this.budgetRequired()
    const runtimeIdentity = requiredProviderBudget ? this.runtimeIdentity() : {}
    const humanChatTitle = requiredProviderBudget && isHumanInteractiveChatTitle(input)
    // Mirrors ProviderClientDispatcher: incomplete price coverage is a warning for every workload
    // under an active enforced daily budget; the reservation stays recorded as unknown liability.
    const unknownCoverageException =
      requiredProviderBudget &&
      hasEnforcedDailyProviderBudget(budgetDecision) &&
      (budgetDecision.quality === 'partial' || budgetDecision.quality === 'unknown')
    const interactiveCoverageException = humanChatTitle && unknownCoverageException
    const knownSpendOverCap =
      (humanChatTitle || unknownCoverageException) &&
      hasExceededEnforcedDailyProviderBudgetByKnownSpend(budgetDecision)
    const enforcementDenied = isAIBudgetEnforcementDenied(budgetDecision)

    if (requiredProviderBudget && budgetDecision.quality !== 'complete') {
      console.warn('[ai-budget] provider egress has incomplete price coverage', {
        event:
          unknownCoverageException && !knownSpendOverCap && !enforcementDenied
            ? 'provider_budget_coverage_warning'
            : 'provider_budget_coverage_denied',
        decision: knownSpendOverCap
          ? 'known_spend_over_cap'
          : enforcementDenied
            ? 'enforced_budget_would_block'
            : interactiveCoverageException
              ? 'interactive_chat_allowed_unknown_liability'
              : unknownCoverageException
                ? 'background_allowed_unknown_liability'
                : humanChatTitle
                  ? 'interactive_chat_title_exception_not_applicable'
                  : 'background_exception_not_applicable',
        tenant_id: safeProviderIdentifier(tenantId) ?? 'unknown',
        runtime_key: boundedIdentifier(input.runtimeKey, 'unknown'),
        attempt_id: start.attemptId,
        runtime_environment:
          safeProviderIdentifier(runtimeIdentity.runtimeEnvironment) ?? 'unknown',
        runtime_process_name: safeProviderIdentifier(runtimeIdentity.processName) ?? 'unknown',
        workload: boundedIdentifier(input.workload, 'unknown'),
        provider: safeProviderIdentifier(input.provider) ?? 'unknown',
        model: safeProviderIdentifier(input.model) ?? 'unknown',
        protocol: safeProviderIdentifier(input.protocol) ?? 'unknown',
        budget_quality: budgetDecision.quality,
        enforcement_active: budgetDecision.enforcementActive,
        reservations: budgetDecision.reservations.map((row) => ({
          budget_key: safeProviderIdentifier(row.budgetKey) ?? 'unknown',
          currency: safeProviderIdentifier(row.currency) ?? 'unknown',
          policy_mode: row.policyMode,
          estimate_quality: row.estimateQuality,
          amount_known: row.estimateAmountMicros !== null,
          decision_quality: row.decisionQuality,
          would_block: row.wouldBlock,
        })),
      })
    }

    if (knownSpendOverCap || enforcementDenied) {
      const endedAt = this.now()
      await this.ledger.finish({
        attemptId: start.attemptId,
        tenantId,
        terminalStatus: 'failed',
        endedAt,
        latencyMs: Math.max(0, endedAt.getTime() - effectiveStartedAt.getTime()),
        streamCompleted: input.streamRequested === true ? false : null,
        usageQuality: 'unknown',
        errorClass: 'AIBudgetExceededError',
        errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
      })
      await this.budget.releaseNotDelivered({
        tenantId,
        attemptId: start.attemptId,
        proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'),
        observedAt: endedAt,
      })
      const costBudget = budgetDecision.reservations.find(row => isAICostBudgetKey(row.budgetKey))?.budgetKey
      throw new AIBudgetExceededError({ resumeAt: aiBudgetResumeAt(budgetDecision.reservations),
        budgetKey: costBudget && isAICostBudgetKey(costBudget) ? costBudget : undefined })
    }

    const pricedAdmission = requiredProviderBudget
      ? issueProviderBudgetEgressAdmission({
          decision: budgetDecision,
          tenantId,
          attemptId: start.attemptId,
          runtimeIdentity,
        })
      : undefined
    const providerBudgetAdmission =
      pricedAdmission ??
      (unknownCoverageException
        ? issueUnknownCoverageEgressAdmission({
            decision: budgetDecision,
            tenantId,
            attemptId: start.attemptId,
            runtimeIdentity,
          })
        : undefined)
    if (requiredProviderBudget && !providerBudgetAdmission) {
      const endedAt = this.now()
      await this.ledger.finish({
        attemptId: start.attemptId,
        tenantId,
        terminalStatus: 'failed',
        endedAt,
        latencyMs: Math.max(0, endedAt.getTime() - effectiveStartedAt.getTime()),
        streamCompleted: input.streamRequested === true ? false : null,
        usageQuality: 'unknown',
        errorClass: 'ProviderBudgetCoverageError',
        // Persist the no-transport proof code; the caller receives the coverage error below.
        errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
      })
      await this.budget.releaseNotDelivered({
        tenantId,
        attemptId,
        proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'),
        observedAt: endedAt,
      })
      throw new AccountedProviderCallError(
        'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
        'Provider egress requires a complete known-price reservation under an active tenant daily USD enforcement policy.'
      )
    }
    return {
      attemptId: start.attemptId,
      tenantId,
      providerBudgetAdmission,
      startedAt: effectiveStartedAt,
      itemCount,
      requestCount,
      streamRequested: input.streamRequested === true,
    }
  }

  private async finishFailedAttempt(input: {
    attemptId: string
    tenantId: string
    startedAt: Date
    requestCount: bigint | null
    streamCompleted: boolean | null
    error: unknown
    providerRequestId?: string | null
    providerErrorType?: string | null
    providerErrorCode?: string | null
  }): Promise<void> {
    const endedAt = this.now()
    const failure = classify(input.error)
    // When the caller attached what the provider said, the outcome row keeps the provider's
    // symbolic status and the key-issue class, so "quota exhausted" is readable from the ledger.
    const attached = failure.httpStatus === 402
      ? (await readProviderFailure(input.error)).detail
      : input.error instanceof AccountedProviderCallError ? input.error.providerDetail : undefined
    const keyIssue = attached
      ? classifyProviderKeyIssue({ httpStatus: failure.httpStatus, detail: attached })
      : null
    try {
      await this.ledger.finish({
        attemptId: input.attemptId,
        tenantId: input.tenantId,
        terminalStatus: failure.status,
        endedAt,
        latencyMs: Math.max(0, endedAt.getTime() - input.startedAt.getTime()),
        streamCompleted: input.streamCompleted,
        httpStatus: failure.httpStatus,
        providerRequestId: safeProviderIdentifier(input.providerRequestId, 200),
        usageQuality: 'unknown',
        providerErrorType: safeProviderIdentifier(
          input.providerErrorType ?? attached?.errorStatus,
          100
        ),
        providerErrorCode: safeProviderIdentifier(input.providerErrorCode ?? keyIssue?.reason, 100),
        providerErrorMessage: failure.httpStatus === 402 ? redactProviderErrorMessage(attached?.message) : null,
        errorClass: failure.errorClass,
        errorCode: failure.errorCode,
      })
    } catch (ledgerError) {
      try {
        await this.budget.retainUnknownLiability({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          reasonCode: 'terminal_ledger_persistence_failed',
          observedAt: endedAt,
        })
      } catch (budgetError) {
        throw new AggregateError(
          [input.error, ledgerError, budgetError],
          'Provider call and terminal accounting persistence failed'
        )
      }
      throw new AggregateError(
        [input.error, ledgerError],
        'Provider call and terminal ledger persistence failed'
      )
    }
    const providerFailureProof =
      input.error instanceof ProviderRequestNotSentError
        ? null
        : providerFailureNoDeliveryProof(failure)
    if (providerFailureProof) {
      try {
        await this.budget.releaseNotDelivered({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          proof: providerFailureProof,
          observedAt: endedAt,
        })
        return
      } catch {
        // The database refused the proof (or is unreachable): keep today's handling below, which
        // settles request cost or retains unknown liability. Liability is never dropped silently.
      }
    }
    if (input.error instanceof ProviderRequestNotSentError) {
      try {
        await this.budget.releaseNotDelivered({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          proof: input.error.budgetProof,
          observedAt: endedAt,
        })
      } catch (releaseError) {
        try {
          await this.budget.retainUnknownLiability({
            tenantId: input.tenantId,
            attemptId: input.attemptId,
            reasonCode: 'provider_no_delivery_proof_rejected',
            observedAt: endedAt,
          })
        } catch (liabilityError) {
          throw new AggregateError(
            [input.error, releaseError, liabilityError],
            'Provider call failed and no-delivery proof could not be retained safely'
          )
        }
        throw new AggregateError(
          [input.error, releaseError],
          'Provider call failed and no-delivery proof was retained as unknown liability'
        )
      }
    } else if (input.requestCount !== null) {
      try {
        await this.budget.settleActual({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          usage: { otherUnits: { request_count: Number(input.requestCount) } },
          usageQuality: 'unknown',
          observedAt: endedAt,
        })
      } catch (settlementError) {
        try {
          await this.budget.retainUnknownLiability({
            tenantId: input.tenantId,
            attemptId: input.attemptId,
            reasonCode: 'failed_request_cost_settlement_failed',
            observedAt: endedAt,
          })
        } catch (liabilityError) {
          throw new AggregateError(
            [input.error, settlementError, liabilityError],
            'Provider call failed and request-cost liability persistence failed'
          )
        }
        throw new AggregateError(
          [input.error, settlementError],
          'Provider call failed and request-cost settlement failed'
        )
      }
    } else {
      try {
        await this.budget.retainUnknownLiability({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          reasonCode: 'provider_delivery_unknown',
          observedAt: endedAt,
        })
      } catch (budgetError) {
        throw new AggregateError(
          [input.error, budgetError],
          'Provider call failed and budget lifecycle persistence failed'
        )
      }
    }
  }

  private async finishSuccessfulAttempt(input: {
    attemptId: string
    tenantId: string
    startedAt: Date
    itemCount: bigint | null
    requestCount: bigint | null
    streamCompleted: boolean | null
    result: AccountedProviderExecutionResult<unknown>
  }): Promise<void> {
    // Keep terminal persistence outside the provider-error catch. If this
    // write fails after successful egress, the start intentionally remains
    // outcome-less and is discoverable by the missing-terminal monitor.
    const endedAt = this.now()
    const usage = parseProviderUsage(input.result.usagePayload)
    const observedUnits = {
      ...usage.normalized.otherUnits,
      ...(input.itemCount !== null ? { item_count: Number(input.itemCount) } : {}),
      ...(input.requestCount !== null ? { request_count: Number(input.requestCount) } : {}),
    }
    const normalizedUsage = {
      ...usage.normalized,
      ...(Object.keys(observedUnits).length > 0 ? { otherUnits: observedUnits } : {}),
    }
    const normalizedUsageQuality = usage.quality
    try {
      await this.ledger.finish({
        attemptId: input.attemptId,
        tenantId: input.tenantId,
        terminalStatus: 'succeeded',
        endedAt,
        latencyMs: Math.max(0, endedAt.getTime() - input.startedAt.getTime()),
        streamCompleted: input.streamCompleted,
        httpStatus: input.result.httpStatus ?? input.result.response?.status ?? null,
        providerRequestId:
          safeProviderIdentifier(input.result.providerRequestId, 200) ??
          responseRequestId(input.result.response),
        reportedModel: safeProviderIdentifier(input.result.reportedModel, 200),
        usage: normalizedUsage,
        usageQuality: normalizedUsageQuality,
        rawProviderUsage: usage.raw,
        usageParserVersion: usage.parserVersion,
      })
    } catch (ledgerError) {
      try {
        await this.budget.retainUnknownLiability({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          reasonCode: 'terminal_ledger_persistence_failed',
          observedAt: endedAt,
        })
      } catch (budgetError) {
        throw new AggregateError(
          [ledgerError, budgetError],
          'Terminal ledger and budget liability persistence failed'
        )
      }
      throw ledgerError
    }
    try {
      await this.budget.settleActual({
        tenantId: input.tenantId,
        attemptId: input.attemptId,
        usage: normalizedUsage,
        usageQuality: normalizedUsageQuality,
        observedAt: endedAt,
      })
    } catch (settlementError) {
      try {
        await this.budget.retainUnknownLiability({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          reasonCode: 'budget_settlement_failed',
          observedAt: endedAt,
        })
      } catch (liabilityError) {
        throw new AggregateError(
          [settlementError, liabilityError],
          'Budget settlement and unknown-liability persistence failed'
        )
      }
      throw settlementError
    }
  }
}
