import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { persistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import { resolveCapturedInteractiveObserverQueueNames } from '../../queues/runtimeQueueNames'
import { OperationError } from '../../utils/errors'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from '../standardEmployees'
import { ChatWorkerHealthRegistry } from './ChatWorkerHealthRegistry'
import { isDemoRequestChatExecutionEnabled } from '../../config/demoRequestChatExecution'

export const AI_EMPLOYEE_CHAT_WORKER_FRESHNESS_MS = 45_000

export interface ChatWorkerHeartbeat {
  status: string
  last_seen_at: Date
  queues: string[]
}

interface ChatRuntimeResolverPort {
  resolve(input: {
    workload: 'chat.primary'
    credentialMode: 'metadata'
    userId: string
    tenantId: string
    legacyRuntimeKey: 'global.default'
    requestId?: string | null
  }): Promise<unknown>
}

type ChatRuntimeFailureClass =
  | 'model'
  | 'catalog'
  | 'runtime_key'
  | 'override'
  | 'provider_credential'
  | 'unknown'

type ChatRuntimeFailureDiagnostic = Readonly<{
  reason: ChatRuntimeFailureClass
  config_key: string | null
}>

const CHAT_RUNTIME_FAILURE_DIAGNOSTICS: Readonly<Record<string, ChatRuntimeFailureDiagnostic>> = {
  AI_RUNTIME_MODEL_NOT_CONFIGURED: { reason: 'model', config_key: 'ai.runtime_profiles' },
  AI_RUNTIME_STALE_MODEL_OVERRIDE: { reason: 'override', config_key: 'overrideModel' },
  AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING: {
    reason: 'provider_credential',
    config_key: 'tenant_api_keys',
  },
  AI_WORKLOAD_CATALOG_VERSION_MISMATCH: {
    reason: 'catalog',
    config_key: 'ai.workload_rollout',
  },
  AI_WORKLOAD_RUNTIME_KEY_MISMATCH: {
    reason: 'runtime_key',
    config_key: 'ai.runtime_profiles',
  },
  AI_WORKLOAD_MODEL_OVERRIDE_FORBIDDEN: {
    reason: 'override',
    config_key: 'overrideModel',
  },
}

const CHAT_RUNTIME_OPERATION_ERROR_CODES = new Set([
  'CHAT_PROVIDER_CREDENTIAL_MISSING',
  'CHAT_RUNTIME_MODEL_NOT_CONFIGURED',
  'CHAT_RUNTIME_NOT_CONFIGURED',
  'CHAT_RUNTIME_RESOLUTION_UNAVAILABLE',
])

const CHAT_RUNTIME_DIAGNOSTIC_CONFIG_KEYS: Readonly<
  Record<Exclude<ChatRuntimeFailureClass, 'unknown'>, string>
> = {
  model: 'ai.runtime_profiles',
  catalog: 'ai.workload_rollout',
  runtime_key: 'ai.runtime_profiles',
  override: 'overrideModel',
  provider_credential: 'tenant_api_keys',
}

function chatRuntimeFailureDiagnostic(error: unknown): ChatRuntimeFailureDiagnostic {
  const code =
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null
  if (code && Object.prototype.hasOwnProperty.call(CHAT_RUNTIME_FAILURE_DIAGNOSTICS, code)) {
    return CHAT_RUNTIME_FAILURE_DIAGNOSTICS[code]
  }
  return { reason: 'unknown', config_key: null }
}

/** Only these fixed diagnostic pairs may cross the chat route boundary. */
export function safeChatRuntimeFailureParams(
  code: string,
  params?: Record<string, string | number | boolean | null>
): ChatRuntimeFailureDiagnostic | undefined {
  if (!CHAT_RUNTIME_OPERATION_ERROR_CODES.has(code)) return undefined
  const reasonClass = params?.reason
  const configKey = params?.config_key
  if (reasonClass === 'unknown' && configKey === null) {
    return { reason: 'unknown', config_key: null }
  }
  if (
    typeof reasonClass !== 'string' ||
    !Object.prototype.hasOwnProperty.call(CHAT_RUNTIME_DIAGNOSTIC_CONFIG_KEYS, reasonClass) ||
    typeof configKey !== 'string' ||
    CHAT_RUNTIME_DIAGNOSTIC_CONFIG_KEYS[
      reasonClass as Exclude<ChatRuntimeFailureClass, 'unknown'>
    ] !== configKey
  ) {
    return undefined
  }
  return {
    reason: reasonClass as Exclude<ChatRuntimeFailureClass, 'unknown'>,
    config_key: configKey,
  }
}

export function hasFreshAiEmployeeChatWorker(
  rows: ChatWorkerHeartbeat[],
  now = new Date(),
  observedQueueNames = resolveCapturedInteractiveObserverQueueNames('ai_employee_chat')
): boolean {
  const observedQueues = new Set(observedQueueNames)
  return rows.some(
    (row) =>
      row.status === 'running' &&
      row.last_seen_at instanceof Date &&
      now.getTime() - row.last_seen_at.getTime() <= AI_EMPLOYEE_CHAT_WORKER_FRESHNESS_MS &&
      Array.isArray(row.queues) &&
      row.queues.some((queue) => observedQueues.has(queue))
  )
}

export function resolveChatMessageIdempotencyKey(input: {
  tenantId: string
  threadId: string
  userId: string
  headerValue?: string | string[]
  bodyValue?: string
  fallbackTraceId: string
}): string {
  const header = Array.isArray(input.headerValue) ? input.headerValue[0] : input.headerValue
  const clientKey = input.bodyValue?.trim() || header?.trim() || input.fallbackTraceId
  if (clientKey.length < 8 || clientKey.length > 200) {
    throw new OperationError(
      'Idempotency-Key must be between 8 and 200 characters',
      'INVALID_IDEMPOTENCY_KEY',
      400
    )
  }
  return `chat-message-create:${input.tenantId}:${input.threadId}:${input.userId}:${clientKey}`
}

export class ChatAdmissionService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly runtimeResolver: ChatRuntimeResolverPort = persistentAIWorkloadResolver,
    private readonly observedAiEmployeeQueues: () => string[] = () =>
      resolveCapturedInteractiveObserverQueueNames('ai_employee_chat'),
    // Built over the same connection this service was given, so a caller that injects a database
    // gets a registry reading that database and not a process-wide one reading another.
    private readonly workerHealth: ChatWorkerHealthRegistry = new ChatWorkerHealthRegistry(db)
  ) {}

  async preflight(input: {
    tenantId: string
    userId: string
    assignedAgentId?: string | null
    requestId?: string | null
    allowUnavailableWorker?: boolean
  }): Promise<{ agentId: string }> {
    const baseAgentQuery = () =>
      this.db
        .selectFrom('agent')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'active')

    let agent: { id: string } | undefined
    try {
      if (input.assignedAgentId) {
        agent = await baseAgentQuery().where('id', '=', input.assignedAgentId).executeTakeFirst()
      } else {
        // No explicit assignment (e.g. a brand-new thread): default to the tenant's canonical
        // chat identity, SARA, rather than an arbitrary AI Employee. Do NOT order by
        // `updated_at` with no other predicate here — that previously picked whichever agent
        // row happened to be most recently touched (e.g. "Sherlock"/"Sheldon"), and the pick
        // gets persisted onto the thread permanently on the first message.
        agent = await baseAgentQuery()
          .where('agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY)
          .executeTakeFirst()
        if (!agent) {
          // The canonical identity is missing or inactive for this tenant (should not happen
          // post-bootstrap). Keep chat usable rather than hard-failing, using the same
          // most-recently-updated fallback as before this fix.
          agent = await baseAgentQuery().orderBy('updated_at', 'desc').executeTakeFirst()
        }
      }
    } catch {
      throw new OperationError(
        'Chat AI employee status could not be verified. Try again when Core is healthy.',
        'CHAT_AGENT_STATUS_UNAVAILABLE',
        503
      )
    }
    if (!agent) {
      throw new OperationError(
        input.assignedAgentId
          ? 'The AI employee assigned to this chat is not active in this workspace.'
          : 'No active AI employee is available for chat in this workspace.',
        'CHAT_AGENT_NOT_CONFIGURED',
        409
      )
    }

    try {
      await this.runtimeResolver.resolve({
        workload: 'chat.primary',
        // Admission needs to know that a credential exists, not its plaintext. An approved local or
        // custom endpoint is served only through the transport and refuses a plaintext request.
        credentialMode: 'metadata',
        userId: input.userId,
        tenantId: input.tenantId,
        legacyRuntimeKey: 'global.default',
        requestId: input.requestId,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message.toLowerCase() : ''
      const resolverCode =
        error &&
        typeof error === 'object' &&
        'code' in error &&
        typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : ''
      const diagnostic = chatRuntimeFailureDiagnostic(error)
      console.warn('[ChatAdmissionService] chat runtime resolution failed', {
        reason: diagnostic.reason,
        config_key: diagnostic.config_key,
      })
      if (resolverCode === 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING') {
        throw new OperationError(
          'Chat cannot use the configured model because this workspace has no active matching provider credential. Add it in Settings > Provider credentials.',
          'CHAT_PROVIDER_CREDENTIAL_MISSING',
          409,
          diagnostic
        )
      }
      if (resolverCode === 'AI_RUNTIME_MODEL_NOT_CONFIGURED') {
        throw new OperationError(
          'Chat has no AI model configured. Choose a model in Settings > AI Runtime.',
          'CHAT_RUNTIME_MODEL_NOT_CONFIGURED',
          409,
          diagnostic
        )
      }
      const configurationFailure =
        detail.includes('no ai model configured') ||
        detail.includes('no active tenant') ||
        detail.includes('api key configured') ||
        resolverCode === 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH' ||
        resolverCode === 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH' ||
        resolverCode === 'AI_WORKLOAD_MODEL_OVERRIDE_FORBIDDEN'
      throw new OperationError(
        configurationFailure
          ? 'Chat has no usable AI model and tenant provider credential. Configure Workspace AI before sending a message.'
          : 'Chat runtime configuration could not be verified. Try again when Core is healthy.',
        configurationFailure
          ? 'CHAT_RUNTIME_NOT_CONFIGURED'
          : 'CHAT_RUNTIME_RESOLUTION_UNAVAILABLE',
        configurationFailure ? 409 : 503,
        diagnostic
      )
    }

    // Demo request execution has no queue worker. In queue mode, a human message can wait
    // for a worker after dispatch, while prewarm still requires a fresh worker.
    if (isDemoRequestChatExecutionEnabled()) return { agentId: agent.id }

    const isFreshWorker = (rows: ChatWorkerHeartbeat[]) =>
      hasFreshAiEmployeeChatWorker(rows, new Date(), this.observedAiEmployeeQueues())

    let heartbeats: ChatWorkerHeartbeat[]
    try {
      heartbeats = await this.workerHealth.read(isFreshWorker)
    } catch {
      throw new OperationError(
        'Chat worker health could not be verified. Try again when Core is healthy.',
        'CHAT_WORKER_STATUS_UNAVAILABLE',
        503
      )
    }
    if (!isFreshWorker(heartbeats) && !input.allowUnavailableWorker) {
      throw new OperationError(
        'Chat cannot accept this turn because the AI employee worker is unavailable. Try again after the worker is healthy.',
        'CHAT_WORKER_UNAVAILABLE',
        503
      )
    }

    return { agentId: agent.id }
  }
}

export const chatAdmissionService = new ChatAdmissionService()
