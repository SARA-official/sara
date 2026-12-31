import { z } from 'zod'
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  ApiErrorEnvelope,
  ApiErrorParam,
  ChatRuntimeEvent,
  ChatRuntimeLiveness,
  ChatRuntimePresentationScope,
  ErrorCode,
  RuntimeEventPhase,
} from '@sara/contracts'
import { OperationError } from '../../utils/errors'
import { chatOverridesSchema } from '../../ai-runtime/profiles/chatSettings'

export const relaxedUuid = (message: string = 'Invalid ID format') =>
  z
    .string()
    .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, message)

export const CHAT_THREAD_MODES = [
  'standard',
  'brainstorm',
  'research',
  'structure',
  'fact_check',
] as const

export const createThreadSchema = z
  .object({
    tenant_id: relaxedUuid('Invalid tenant ID format').optional(),
    client_thread_id: relaxedUuid('Invalid client thread ID format').optional(),
    context_type: z
      .enum(['none', 'inbox', 'task', 'contact', 'project', 'company'])
      .optional()
      .nullable(),
    context_id: relaxedUuid('Invalid context ID format').optional().nullable(),
    hat_id: relaxedUuid('Invalid hat ID format').optional().nullable(),
    current_mode: z.enum(CHAT_THREAD_MODES).optional(),
    ai_settings: chatOverridesSchema.nullable().optional(),
    title: z.string().optional().nullable(),
    detected_entities: z.array(z.any()).optional().nullable(),
    is_archived: z.boolean().optional().default(false),
  })
  .transform((data) => ({
    tenant_id: data.tenant_id ?? null,
    client_thread_id: data.client_thread_id,
    context_type: data.context_type ?? null,
    context_id: data.context_id ?? null,
    hat_id: data.hat_id ?? null,
    current_mode: data.current_mode ?? 'standard',
    ai_settings: data.ai_settings ?? null,
    title: data.title ?? null,
    detected_entities: data.detected_entities ?? null,
    is_archived: data.is_archived ?? false,
  }))

export const updateThreadSchema = z.object({
  visibility: z.never().optional(),
  title: z.string().optional(),
  is_archived: z.boolean().optional(),
  current_mode: z.enum(CHAT_THREAD_MODES).optional(),
  ai_settings: chatOverridesSchema.nullable().optional(),
  hat_id: relaxedUuid('Invalid hat ID format').optional().nullable(),
  detected_entities: z.array(z.any()).optional(),
})

export const CHAT_API_ERROR_SCHEMA = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'retryable'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        field: { type: 'string' },
        params: { type: 'object', additionalProperties: true },
        retryable: { type: 'boolean' },
      },
    },
    trace_id: { type: 'string' },
  },
} as const

const CHAT_ERROR_CODE_BY_LEGACY_CODE: Readonly<Record<string, ErrorCode>> = {
  UNAUTHORIZED: 'CHAT_UNAUTHORIZED',
  FORBIDDEN: 'CHAT_FORBIDDEN',
  NOT_FOUND: 'CHAT_RESOURCE_NOT_FOUND',
  VALIDATION_ERROR: 'CHAT_VALIDATION_FAILED',
  FEATURE_DISABLED: 'CHAT_FEATURE_DISABLED',
  MISSING_TENANT: 'CHAT_TENANT_REQUIRED',
  STRICT_COMMAND_SCHEMA_REQUIRED: 'CHAT_COMMAND_SCHEMA_REQUIRED',
  PERMISSION_DENIED: 'CHAT_PERMISSION_DENIED',
  UNSUPPORTED_MEDIA_TYPE: 'CHAT_UNSUPPORTED_MEDIA_TYPE',
  CORE_RESULT_MISSING: 'CHAT_CORE_RESULT_MISSING',
}
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504])

export function isRetryableChatStatusCode(statusCode: number): boolean {
  return RETRYABLE_STATUS_CODES.has(statusCode)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function requestTraceId(request: FastifyRequest): string | undefined {
  const traceId = (request as FastifyRequest & { traceId?: unknown }).traceId
  if (typeof traceId === 'string' && traceId.trim()) return traceId
  return typeof request.id === 'string' && request.id.trim() ? request.id : undefined
}

function fallbackChatErrorCode(statusCode: number): ErrorCode {
  const byStatus: Record<number, ErrorCode> = {
    400: 'CHAT_VALIDATION_FAILED',
    401: 'CHAT_UNAUTHORIZED',
    403: 'CHAT_FORBIDDEN',
    404: 'CHAT_RESOURCE_NOT_FOUND',
    409: 'CHAT_CONFLICT',
    413: 'CHAT_PAYLOAD_TOO_LARGE',
    415: 'CHAT_UNSUPPORTED_MEDIA_TYPE',
    429: 'CHAT_RATE_LIMITED',
    503: 'CHAT_UNAVAILABLE',
  }
  return byStatus[statusCode] ?? 'CHAT_INTERNAL_ERROR'
}

export function canonicalChatErrorCode(code: unknown, fallback: ErrorCode): ErrorCode {
  if (typeof code !== 'string' || !code.trim()) return fallback
  const normalized = code.trim().toUpperCase()
  if (normalized.startsWith('CHAT_')) return normalized
  const mapped = CHAT_ERROR_CODE_BY_LEGACY_CODE[normalized]
  if (mapped) return mapped
  return /^[A-Z][A-Z0-9]*(?:_[A-Z][A-Z0-9]*)+$/u.test(normalized) ? normalized : fallback
}

export function chatApiError(input: {
  code: ErrorCode
  message: string
  retryable: boolean
  field?: string
  params?: Record<string, ApiErrorParam>
  traceId?: string
}): ApiErrorEnvelope {
  return {
    error: {
      code: input.code,
      message: input.message,
      retryable: input.retryable,
      ...(input.field ? { field: input.field } : {}),
      ...(input.params ? { params: input.params } : {}),
    },
    ...(input.traceId ? { trace_id: input.traceId } : {}),
  }
}

/**
 * Serialize an unexpected chat failure without allowing implementation diagnostics to cross the
 * public API boundary. The original error is accepted deliberately so callers cannot accidentally
 * substitute its message while attaching additional typed error params.
 */
export function unexpectedChatApiError(
  _error: unknown,
  input: {
    params?: Record<string, ApiErrorParam>
    traceId?: string
  } = {}
): ApiErrorEnvelope {
  return chatApiError({
    code: 'CHAT_INTERNAL_ERROR',
    message: 'The chat request could not be completed.',
    retryable: true,
    params: input.params,
    traceId: input.traceId,
  })
}

export function normalizeChatErrorPayload(
  payload: unknown,
  statusCode: number,
  traceId?: string
): ApiErrorEnvelope {
  const outer = isRecord(payload) ? payload : {}
  const nested = isRecord(outer.error) ? outer.error : {}
  const legacyCode =
    typeof nested.code === 'string'
      ? nested.code
      : typeof outer.code === 'string'
        ? outer.code
        : undefined
  const message =
    typeof nested.message === 'string'
      ? nested.message
      : typeof outer.error === 'string'
        ? outer.error
        : typeof outer.message === 'string'
          ? outer.message
          : typeof payload === 'string'
            ? payload
            : 'Chat request failed'
  return chatApiError({
    code: canonicalChatErrorCode(legacyCode, fallbackChatErrorCode(statusCode)),
    message,
    retryable:
      typeof nested.retryable === 'boolean'
        ? nested.retryable
        : RETRYABLE_STATUS_CODES.has(statusCode),
    field: typeof nested.field === 'string' ? nested.field : undefined,
    params: isRecord(nested.params)
      ? (nested.params as Record<string, ApiErrorParam>)
      : legacyCode && !legacyCode.startsWith('CHAT_')
        ? { legacy_code: legacyCode }
        : undefined,
    traceId: typeof outer.trace_id === 'string' ? outer.trace_id : traceId,
  })
}

export function chatRouteErrorHandler(
  error: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply
) {
  const statusCode =
    error instanceof OperationError
      ? error.statusCode
      : isRecord(error) && typeof error.statusCode === 'number'
        ? error.statusCode
        : error instanceof z.ZodError
          ? 400
          : 500
  const operationCode = error instanceof OperationError ? error.code : undefined
  const zodField =
    error instanceof z.ZodError && error.issues[0]?.path.length
      ? error.issues[0].path.map(String).join('.')
      : undefined
  return reply.status(statusCode).send(
    chatApiError({
      code: canonicalChatErrorCode(operationCode, fallbackChatErrorCode(statusCode)),
      message: error.message || 'Chat request failed',
      retryable: isRetryableChatStatusCode(statusCode),
      field: zodField,
      params:
        operationCode && !operationCode.startsWith('CHAT_')
          ? { legacy_code: operationCode }
          : undefined,
      traceId: requestTraceId(request),
    })
  )
}

/** Installs the canonical error boundary on one encapsulated chat route plugin. */
export function registerChatErrorContract(fastify: FastifyInstance): void {
  fastify.setErrorHandler(chatRouteErrorHandler)
  fastify.addHook('preSerialization', async (request, reply, payload) =>
    reply.statusCode < 400
      ? payload
      : normalizeChatErrorPayload(payload, reply.statusCode, requestTraceId(request))
  )
}

/**
 * Semantic message emitters live in `services/chat/chatSemanticMessages.ts`, where every writer —
 * routes, lifecycle service, recovery service — reaches them. They are re-exported here because the
 * chat routes and their contract tests have addressed this module since 1A.
 */
export {
  backgroundHandoffSemanticFields,
  capabilityHandoffSemanticFields,
  CHAT_MESSAGE_KEYS,
  evidenceResearchHandoffSemanticFields,
  persistChatSemanticNotice,
  runFailedSemanticFields,
  runStoppedSemanticFields,
  runtimeStatusSemanticFields,
  type ChatSemanticMessageFields,
} from '../../services/chat/chatSemanticMessages'

/* ---------------------------------------------------------------------------------------------- */
/* Step failures                                                                                     */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The codes a *step* of a turn fails with.
 *
 * A step is not the stream. `CHAT_STREAM_INTERRUPTED` says the connection carrying the reply ended
 * before the reply did, and it is the fallback `buildChatRuntimeEvent` applies to any errored event
 * that names no code of its own. A tool step that failed inside a stream which then went on to
 * deliver a complete reply is a different event, and reporting it as an interrupted stream tells the
 * reader their reply was lost when it was not.
 */
export const CHAT_STEP_FAILED_CODE: ErrorCode = 'CHAT_STEP_FAILED'
/** A step failed because a connected system did not answer. Nothing about the turn was lost. */
export const CHAT_STEP_UPSTREAM_UNAVAILABLE_CODE: ErrorCode = 'CHAT_STEP_UPSTREAM_UNAVAILABLE'
/** A step ran out of its own time budget. */
export const CHAT_STEP_TIMED_OUT_CODE: ErrorCode = 'CHAT_STEP_TIMED_OUT'

/**
 * Tool Broker codes that mean the *connected system* is what failed.
 *
 * The Broker reports every failure under the single structured code `UPSTREAM_ERROR`, so the outer
 * code alone cannot tell a provider outage apart from a refusal the Broker itself decided
 * (`PRIOR_RUN_TERMINAL`, `UNSUPPORTED_INTENT`, …). `detected.broker_error_code` can, and wins.
 */
const UPSTREAM_BROKER_ERROR_CODES: ReadonlySet<string> = new Set([
  'CONNECTOR_UNAVAILABLE',
  'PROVIDER_REQUEST_FAILED',
  'PROVIDER_RESPONSE_INVALID',
  'RESOURCE_UNAVAILABLE',
])

/** Structured tool codes that mean the same, used when no Broker code was detected. */
const UPSTREAM_STRUCTURED_ERROR_CODES: ReadonlySet<string> = new Set([
  'CIRCUIT_OPEN',
  'UPSTREAM_ERROR',
  'UPSTREAM_UNAVAILABLE',
])

export interface ChatStepFailureContract {
  error_code: ErrorCode
  /**
   * Whether repeating the *same* step can help. Read from `runtime_retryable`, never from
   * `planner_retryable`: the latter says the planner may try a different capability, which is not
   * something the reader can act on by pressing retry.
   */
  retryable: boolean
}

function readUpperCase(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : null
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/**
 * The structured envelope a failed tool step carries in its `error`, when it carries one.
 *
 * `formatStructuredError` (canonical runtime tool executor) writes it as pretty-printed JSON, so the
 * string a progress event carries is either that envelope or ordinary prose.
 */
function parseStructuredStepError(error: unknown): Record<string, unknown> | null {
  if (isRecord(error)) return error
  if (typeof error !== 'string') return null
  const trimmed = error.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * What a failed step reports to the client.
 *
 * Absent any structured detail the answer is the neutral `CHAT_STEP_FAILED` and `retryable: false` —
 * an unexplained failure is still not an interrupted stream, and claiming a retry helps when nothing
 * said so is the same guess in the other direction.
 */
export function chatStepFailureContract(error: unknown): ChatStepFailureContract {
  const envelope = parseStructuredStepError(error)
  if (!envelope) return { error_code: CHAT_STEP_FAILED_CODE, retryable: false }

  const retryable = readBoolean(envelope.runtime_retryable) ?? readBoolean(envelope.retryable)
  const structured = readUpperCase(envelope.error_code) ?? readUpperCase(envelope.code)
  const detected = isRecord(envelope.detected) ? envelope.detected : {}
  const broker = readUpperCase(detected.broker_error_code)

  const code =
    structured === 'UPSTREAM_TIMEOUT'
      ? CHAT_STEP_TIMED_OUT_CODE
      : broker
        ? UPSTREAM_BROKER_ERROR_CODES.has(broker)
          ? CHAT_STEP_UPSTREAM_UNAVAILABLE_CODE
          : CHAT_STEP_FAILED_CODE
        : structured && UPSTREAM_STRUCTURED_ERROR_CODES.has(structured)
          ? CHAT_STEP_UPSTREAM_UNAVAILABLE_CODE
          : CHAT_STEP_FAILED_CODE

  return { error_code: code, retryable: retryable ?? false }
}

function runtimePhase(event: string, data: Record<string, unknown>): RuntimeEventPhase {
  if (['started', 'running', 'completed', 'errored'].includes(String(data.phase))) {
    return data.phase as RuntimeEventPhase
  }
  if (event === 'error') return 'errored'
  if (event === 'done' || event === 'persisted_message' || event.endsWith('_completed')) {
    return 'completed'
  }
  return event === 'connected' || event.endsWith('_started') ? 'started' : 'running'
}

function runtimeLiveness(
  phase: RuntimeEventPhase,
  data: Record<string, unknown>
): ChatRuntimeLiveness {
  if (['healthy', 'quiet', 'stale', 'terminal'].includes(String(data.liveness))) {
    return data.liveness as ChatRuntimeLiveness
  }
  return phase === 'completed' || phase === 'errored' ? 'terminal' : 'healthy'
}

function runtimePresentationScope(data: Record<string, unknown>): ChatRuntimePresentationScope {
  return data.presentation_scope === 'primary' || data.presentation_scope === 'debug'
    ? data.presentation_scope
    : 'debug'
}

export function buildChatRuntimeEvent(
  event: string,
  value: unknown,
  occurredAt = new Date().toISOString()
): ChatRuntimeEvent {
  const data = isRecord(value) ? value : {}
  const phase = runtimePhase(event, data)
  return {
    // Legacy and loosely typed event producers are diagnostic until a typed producer explicitly
    // opts them into the primary timeline. Transport must never infer visibility from prose.
    presentation_scope: runtimePresentationScope(data),
    status_key:
      typeof data.status_key === 'string' && data.status_key.trim()
        ? data.status_key
        : phase === 'errored'
          ? 'failed'
          : phase === 'completed'
            ? 'completed'
            : 'running',
    phase,
    state:
      typeof data.state === 'string' && data.state.trim()
        ? data.state
        : typeof data.status === 'string' && data.status.trim()
          ? data.status
          : event,
    liveness: runtimeLiveness(phase, data),
    retryable:
      typeof data.retryable === 'boolean'
        ? data.retryable
        : phase === 'errored' && event !== 'done',
    error_code:
      phase === 'errored'
        ? canonicalChatErrorCode(data.error_code ?? data.code, 'CHAT_STREAM_INTERRUPTED')
        : null,
    params: isRecord(data.params) ? (data.params as Record<string, ApiErrorParam>) : {},
    occurred_at:
      typeof data.occurred_at === 'string' && data.occurred_at.trim()
        ? data.occurred_at
        : typeof data.created_at === 'string' && data.created_at.trim()
          ? data.created_at
          : occurredAt,
  }
}

export function withChatRuntimeEvent(event: string, value: unknown): Record<string, unknown> {
  const data = isRecord(value) ? value : {}
  return { ...data, ...buildChatRuntimeEvent(event, data) }
}

export function writeChatSseEvent(reply: FastifyReply, event: string, data: unknown): void {
  reply.raw.write(`event: ${event}\n`)
  reply.raw.write(`data: ${JSON.stringify(withChatRuntimeEvent(event, data))}\n\n`)
}

export function writeChatSseFailure(
  reply: FastifyReply,
  input: { message: string; error_code: ErrorCode; retryable: boolean; state: string }
): void {
  writeChatSseEvent(reply, 'error', {
    presentation_scope: 'primary',
    error: input.message,
    error_code: input.error_code,
    retryable: input.retryable,
    status_key: 'failed',
    state: input.state,
    phase: 'errored',
    liveness: 'terminal',
  })
  writeChatSseEvent(reply, 'done', { presentation_scope: 'primary' })
}
