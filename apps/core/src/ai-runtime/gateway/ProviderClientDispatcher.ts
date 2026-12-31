import { getChatTurnSnapshotScope } from '../../services/chat/ChatTurnSnapshot'
import { providerRoute429Cooldown, provider429RouteKey, ROUTE_BYPASSED_429_COOLDOWN, type ProviderRoute429Cooldown, type Route429Bypass } from './providerRoute429Cooldown'
import { FOSS_CUSTOM_MODEL_CATALOG, providerMemoryName, resolveFossProviderPolicy } from '../../services/FossLocalProviderPolicy'
import { serializedOwnerTextProvenance } from '../traces/ownerTextProvenance'
import { DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES, MAIN_MODEL_RESPONSE_LIMIT_NOTICE } from './mainModelResponseLimits'
import { getProviderBudgetSource } from '../usage/budget/ProviderBudgetSourceContext'
import { NATIVE_JUDGMENT_RUNTIME_KEYS } from '../workloads/nativeJudgmentWorkloads'
import { aiWorkloadCompletionTimeoutMs, aiWorkloadStreamSilenceMs } from '../workloads/catalog'
import { providerErrorMessage, redactProviderErrorMessage } from '../usage/providerErrorMessage'
import { getCapabilityByModel, getProviderModelCapability, parseChatModelSelection } from '../capabilities/modelRegistry'
import { providerIdentityFromBaseUrl } from '../../services/ApiKeyService'
import { assertTypeSafeEndpoint } from '../adapters/TypeSafeSystemOneAdapter'
import { attachProviderFailure, emitProviderFailure, type ProviderFailureObservation, classifyProviderKeyIssue, isProviderContentInspectionFailure,
  classifyProviderFailure, type ProviderFailure, type ProviderFailureDetail } from '../usage/providerKeyIssue'
import type { LocalModelFallback } from '../usage/localModelProblem'
import { neverConnected } from '../usage/neverConnected'
import { billingRejection, createProviderBillingMemory, type ProviderBillingMemory, type BillingRejection } from './providerBillingMemory'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { getDatabase } from '../../config/database'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { DatabaseConnectionScope, withIdleDatabaseConnectionsReleased } from '../../config/database-connection-scope'
import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'
import { getCapturedRootManagedRuntimeIdentity } from '../../config/runtimeEnvironment'
import { isAIProviderBudgetRequired } from '../../config/env-loader'
import {
  aiModelRuntimeResolver,
  AIModelRuntimeConfigurationError,
  type ResolvedAIModelRuntime,
} from '../../services/AIModelRuntimeResolver'
import {
  ProviderEgressError,
  providerCompletionTimeoutMs,
  providerFetch,
  type ProviderEndpointPolicy,
  type ProviderFetchOptions,
} from '../../services/providerEgress'
import { providerEgressPolicyService } from '../../services/ProviderEgressPolicyService'
import {
  hasEnforcedDailyProviderBudget,
  hasExceededEnforcedDailyProviderBudgetByKnownSpend,
  issueUnknownCoverageEgressAdmission,
  issueProviderBudgetEgressAdmission,
  ProviderRequestNotSentError,
  type ProviderEgressRuntimeIdentity,
} from '../usage/ProviderAttemptAccounting'
import {
  KyselyProviderAttemptLedger,
  parseProviderUsage,
  safeProviderIdentifier,
  type ProviderAttemptLedger,
  type ProviderAttemptTerminalStatus,
} from '../usage/providerAttempt'
import {
  AIBudgetExceededError,
  AIBudgetReservationService,
  conservativeTextTokenReservation,
  jevNormalizerInputTokenReservation,
  createAIBudgetProviderNotDeliveredProof,
  isAIBudgetEnforcementDenied,
  isAICostBudgetKey,
  type AIBudgetReservationBoundary,
} from '../usage/budget'
import type { SaraToolRuntimeContext } from '../tools'
import {
  createProviderCapacityAdmission,
  NATIVE_JUDGMENT_CAPACITY,
  type ProviderCapacityAdmissionBoundary,
} from './ProviderCapacityAdmission'
import { describeProviderRequestShape } from './providerRequestShape'
import { providerPayloadErrorIdentity } from './providerPayloadCapture'
import { ProviderVisiblePartialError, ProviderStreamInterruptedError, ProviderVisiblePartialRecoveryError, type ProviderVisibleReplyRecovery, type ProviderRequest, type FrozenChatWirePrefix, type FrozenChatWireMessage, type ProviderStreamDeltaHandler } from './types'
import { markStepTiming, recordStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'

/** First serialization only: JSONB object order is not a wire contract. Arrays stay ordered. */
function sortedToolKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedToolKeys)
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedToolKeys((value as Record<string, unknown>)[key])]))
  }
  return value
}

/** Only structural native image fields are holed; ordinary source/user text is never matched. */
function freezeWireMessage(message: unknown, wire: Readonly<Pick<FrozenChatWirePrefix, 'images'>>, occurrence: { index: number }): FrozenChatWireMessage {
  const holes = new WeakMap<object, Map<string, { token: string; value: string; ref: FrozenChatWireMessage['images'][number] }>>()
  const entries: Array<{ token: string; value: string; ref: FrozenChatWireMessage['images'][number] }> = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (!value || typeof value !== 'object') return
    const part = value as Record<string, any>
    let holder: Record<string, any> | undefined, key: string | undefined, encoded: string | undefined
    if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      holder = part.image_url; key = 'url'; encoded = holder!.url
    } else if (part.type === 'image' && part.source?.type === 'base64') {
      holder = part.source; key = 'data'; encoded = holder!.data
    } else if (part.type === 'input_image' && typeof part.image_url === 'string') {
      holder = part; key = 'image_url'; encoded = part.image_url
    }
    if (holder && key && typeof encoded === 'string') {
      // Identity comes from the ordered server image_ref carriers, never from equal pixels.
      const carrier = wire.images?.[occurrence.index++]
      if (!carrier || !(encoded === carrier.base64 ||
          encoded === `data:${carrier.mediaType};base64,${carrier.base64}`)) throw new Error('CHAT_RAW_IMAGE_CARRIER_UNAVAILABLE')
      const token = 'CHAT_IMAGE_' + randomUUID()
      // A random placeholder belongs only to this serialization and cannot be supplied as text authority.
      const ref = { asset_id: carrier.assetId, asset_version_id: carrier.assetVersionId,
        base64_sha256: createHash('sha256').update(carrier.base64).digest('hex') }
      const entry = { token, value: carrier.base64, ref }
      holes.set(holder, new Map([[key, entry]])); entries.push(entry)
    }
    Object.values(part).forEach(visit)
  }
  visit(message)
  const raw = JSON.stringify(message, function (key, value) {
    const hole = holes.get(this)?.get(key)
    if (!hole) return value
    return String(value).replace(hole.value, hole.token)
  })
  const segments: string[] = [], images: FrozenChatWireMessage['images'] = []
  let position = 0
  // Serialization order, rather than discovery order, is the physical image order.
  const ordered = entries.map(entry => ({ ...entry, offset: raw.indexOf(entry.token) })).sort((a, b) => a.offset - b.offset)
  for (const entry of ordered) {
    if (entry.offset < position) throw new Error('CHAT_RAW_IMAGE_SEGMENT_INVALID')
    segments.push(raw.slice(position, entry.offset)); images.push(entry.ref)
    position = entry.offset + entry.token.length
  }
  segments.push(raw.slice(position))
  return { segments, images }
}

export function restoreWireMessage(message: FrozenChatWireMessage, wire: Readonly<Pick<FrozenChatWirePrefix, 'images'>>): string {
  if (!Array.isArray(message.segments) || !Array.isArray(message.images) ||
      message.segments.length !== message.images.length + 1) throw new Error('CHAT_RAW_TAPE_INVALID')
  let raw = message.segments[0]
  for (const [index, ref] of message.images.entries()) {
    const carrier = wire.images?.find(image => image.assetId === ref.asset_id && image.assetVersionId === ref.asset_version_id)
    if (!carrier || createHash('sha256').update(carrier.base64).digest('hex') !== ref.base64_sha256) {
      throw new Error('CHAT_RAW_IMAGE_VERSION_OR_ACCESS_CHANGED')
    }
    raw += carrier.base64 + message.segments[index + 1]
  }
  return raw
}

function sameWireValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => sameWireValue(value, right[index]))
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const a = left as Record<string, unknown>, b = right as Record<string, unknown>
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameWireValue(a[key], b[key]))
  }
  return left === right
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
type CredentialResolver = {
  resolveCredentialForModel(input: {
    userId: string | null
    tenantId?: string | null
    agentId?: string | null
    model: string
    maxTokens?: number | null
    nativeIntentEvaluation?: boolean
    runtimeKey?: string
    credentialMode?: 'transport'
  }): Promise<ResolvedAIModelRuntime<'transport'>>
}

export interface ProviderClientDispatcherDependencies {
  credentialResolver?: CredentialResolver
  ledger?: ProviderAttemptLedger
  egressPolicyResolver?: {
    resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null>
  }
  fetchProvider?: (
    url: string,
    init: RequestInit,
    options?: ProviderFetchOptions
  ) => Promise<Response>
  now?: () => Date
  newAttemptId?: () => string
  budget?: AIBudgetReservationBoundary
  runtimeIdentity?: () => { runtimeEnvironment?: string; processName?: string }
  budgetRequired?: () => boolean
  capacityAdmission?: ProviderCapacityAdmissionBoundary
  billingMemory?: ProviderBillingMemory | null
  route429Cooldown?: ProviderRoute429Cooldown
}

type ClassifiedAttemptError = {
  terminalStatus: ProviderAttemptTerminalStatus
  errorClass: string
  errorCode: string
}

/** Delivery failed after successful provider output; never retry a physical success. */
export class ProviderResponseDeliveryError extends Error {
  readonly code = 'PROVIDER_RESPONSE_DELIVERY_FAILED'
  constructor(readonly cause: unknown) {
    super('Provider response delivery failed after successful transport.')
    this.name = 'ProviderResponseDeliveryError'
  }
}

export { ProviderVisiblePartialError } from './types'

export class ProviderCallError extends Error {
  providerDetail?: ProviderFailureDetail
  rateLimitRetryAfterMs?: number
  billingMemoryRejection?: BillingRejection
  route429Cooldown?: Route429Bypass
  /** Set only by the physical frozen-Chat dispatcher, never by a request argument. */
  chatCapacityRecovery?: boolean
  /** Trusted reservation diagnosis, set only after the canonical budget decision. */
  budgetCoverageReason?: 'price_unavailable'
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message)
    this.name = 'ProviderCallError'
  }
}

function rememberedBillingError(tenantId: string, provider: string, rejection: BillingRejection): ProviderCallError | null {
  // A legacy entry cannot prove an Owner Token Plan refusal. Try the primary again.
  if (tenantId === SARA_OWNER_TENANT_ID && provider === 'tokenplan' && !safeUuid(rejection.tokenPlanAttemptId)) return null
  return Object.assign(new ProviderCallError('PROVIDER_HTTP_ERROR',
    'Provider billing rejection remembered for 15 minutes.', rejection.httpStatus), {
    providerDetail: { errorStatus: rejection.errorStatus }, billingMemoryRejection: rejection,
    provider_failure: { provider, reason: 'billing' },
  })
}

/**
 * Serialize an already prepared canonical request without executing dispatch effects.
 * Frozen tools must be the actual resolved bytes; callbacks, credentials and headers are
 * deliberately outside this input. Preview callers supply admitted server state, never HTTP data.
 */
export function serializeCanonicalProviderRequest(input: {
  providerRequest: Readonly<Pick<ProviderRequest, 'provider' | 'protocol' | 'request'>>
  model: string
  wire?: Readonly<Pick<FrozenChatWirePrefix, 'messagesJson' | 'systemJson' | 'model' | 'protocol' | 'images'>> & {
    readonly toolsJson: string
  }
}): {
  requestBody: string
  wireRequest: Record<string, unknown>
  messagesJson: FrozenChatWireMessage[] | undefined
  rawMessages: string[] | undefined
  systemJson: string | undefined
} {
  const { model, wire } = input
  const request = input.providerRequest.request
  const toolsJson = wire?.toolsJson
  const messageKey = Array.isArray(request.messages) ? 'messages' : Array.isArray(request.input) ? 'input' : null
  const messages = messageKey ? request[messageKey] as unknown[] : null
  const systemKey = request.system !== undefined ? 'system' : request.instructions !== undefined ? 'instructions' : null
  let messagesJson: FrozenChatWireMessage[] | undefined
  let rawMessages: string[] | undefined
  let systemJson: string | undefined
  if (wire) {
    if (!messages) throw new ProviderCallError('CHAT_RAW_TAPE_PROTOCOL_UNSUPPORTED', 'The selected provider has no compatible Chat message tape.')
    const prefix = wire.model && wire.model !== model ? [] : wire.messagesJson ?? []
    if (wire.protocol && wire.protocol !== input.providerRequest.protocol && prefix.length) {
      throw new ProviderCallError('CHAT_RAW_TAPE_PROTOCOL_INCOMPATIBLE', 'The frozen Chat prefix belongs to another provider protocol.')
    }
    const priorRaw = prefix.map(message => restoreWireMessage(message, wire))
    if (messages.length < prefix.length) throw new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'The frozen Chat tape was shortened.')
    const occurrence = { index: 0 }
    const tail: FrozenChatWireMessage[] = []
    for (const [index, message] of messages.entries()) {
      const previous = prefix[index]
      if (previous?.images.length) {
        const current = freezeWireMessage(message, wire, occurrence)
        const refs = (entry: FrozenChatWireMessage) => entry.images.map(ref => [ref.asset_id, ref.asset_version_id, ref.base64_sha256])
        if (!sameWireValue(refs(previous), refs(current))) throw new Error('CHAT_RAW_IMAGE_POSITION_CHANGED')
        // The immutable image carrier is freshly authorized; its original server-generated
        // accompanying text/media/inline form stays in the old raw segments across deployments.
      } else if (previous) {
        if (!sameWireValue(JSON.parse(priorRaw[index]!), message)) {
          throw new ProviderCallError('CHAT_RAW_TAPE_PREFIX_CHANGED', 'Previously sent Chat messages changed; provider egress was refused.')
        }
      } else tail.push(freezeWireMessage(message, wire, occurrence))
    }
    if (occurrence.index !== (wire.images?.length ?? 0)) throw new Error('CHAT_RAW_IMAGE_POSITION_CHANGED')
    messagesJson = [...prefix, ...tail]
    rawMessages = [...priorRaw, ...tail.map(message => restoreWireMessage(message, wire))]
    if (systemKey) {
      systemJson = prefix.length && wire.systemJson !== undefined ? wire.systemJson : JSON.stringify(request[systemKey])
      if (!sameWireValue(JSON.parse(systemJson), request[systemKey])) throw new ProviderCallError('CHAT_RAW_SYSTEM_CHANGED', 'The frozen Chat system block changed.')
    }
  }
  // Raw fragments are already valid JSON produced at this same boundary. Never stringify an
  // old tools/message fragment again; capture and fetch receive this exact physical body.
  // Google discovery uses models/<id>; its OpenAI-compatible body uses the bare id:
  // https://ai.google.dev/gemini-api/docs/openai (read 2026-10-21).
  // Keep the canonical request/model untouched for credential binding, ledger and pricing.
  const wireRequest = input.providerRequest.provider === 'google' &&
    input.providerRequest.protocol === 'openai_chat_completions' && model.startsWith('models/')
    ? { ...request, model: model.slice('models/'.length) } : request
  const requestBody = !wire ? JSON.stringify(wireRequest) : '{' + Object.entries(wireRequest).flatMap(([key, value]) => {
    if (value === undefined) return []
    const raw = key === 'tools' && toolsJson !== undefined ? toolsJson
      : key === messageKey && rawMessages ? '[' + rawMessages.join(',') + ']'
        : key === systemKey && systemJson !== undefined ? systemJson : JSON.stringify(value)
    return [JSON.stringify(key) + ':' + raw]
  }).join(',') + '}'
  return { requestBody, wireRequest, messagesJson, rawMessages, systemJson }
}

/** Consume one OpenAI-compatible SSE response without buffering ahead of its awaited consumer. */
async function readOpenAIEventStream(
  response: Response, onDelta: ProviderStreamDeltaHandler, attemptId: string, elapsedMs: () => number
): Promise<{ payload: Record<string, unknown>; completed: boolean; firstChunkMs?: number; error?: unknown }> {
  const payload: Record<string, unknown> = { object: 'chat.completion', choices: [] }
  type Choice = { index: number; message: Record<string, any>; finish_reason: string | null }
  const choices = new Map<number, Choice>()
  const tools = new Map<number, Map<number, Record<string, any>>>()
  const toolDeltas = new Map<number, unknown[]>()
  let done = false, reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let firstChunkMs: number | undefined
  const invalid = (message: string) => new ProviderCallError('PROVIDER_RESPONSE_INVALID', message)
  const consumeEvent = async (data: string): Promise<void> => {
    if (!data) return
    if (done) throw invalid('Provider sent data after its completion marker.')
    if (data === '[DONE]') { done = true; return }
    let event: Record<string, unknown> | null
    try { event = responseRecord(JSON.parse(data)) } catch {
      throw Object.assign(invalid('Malformed provider event JSON.'), { streamEventJsonInvalid: true })
    }
    if (!event) throw invalid('Provider event must be a JSON object.')
    if (event.error) {
      payload.error = event.error
      throw invalid('Provider returned an error event.')
    }
    for (const key of ['id', 'model', 'created', 'system_fingerprint']) {
      if (event[key] === undefined) continue
      if ((key === 'id' || key === 'model') && payload[key] !== undefined && payload[key] !== event[key]) {
        throw invalid('Provider changed response identity during a stream.')
      }
      payload[key] = event[key]
    }
    if (event.usage !== undefined && event.usage !== null) {
      const usage = responseRecord(event.usage)
      if (!usage) throw invalid('Provider usage must be an object.')
      // Retain every observed dimension even if a later usage frame supplies only another one.
      payload.usage = { ...(responseRecord(payload.usage) ?? {}), ...usage }
    }
    if (!Array.isArray(event.choices)) throw invalid('Provider stream choices must be an array.')
    for (const item of event.choices) {
      const source = responseRecord(item)
      const index = source?.index ?? 0
      if (!source || !Number.isSafeInteger(index) || Number(index) < 0) throw invalid('Invalid streamed choice index.')
      let choice = choices.get(Number(index))
      if (!choice) {
        choice = { index: Number(index), message: { role: 'assistant', content: null }, finish_reason: null }
        choices.set(Number(index), choice)
        payload.choices = [...choices.values()].sort((a, b) => a.index - b.index)
      }
      const delta = source.delta === undefined ? {} : responseRecord(source.delta)
      if (!delta) throw invalid('Provider stream delta must be an object.')
      if (choice.finish_reason !== null && Object.keys(delta).length > 0) {
        throw invalid('Provider sent a delta after finishing that choice.')
      }
      if (delta.role !== undefined && delta.role !== 'assistant') throw invalid('Invalid streamed message role.')
      if (delta.content !== undefined && delta.content !== null) {
        if (typeof delta.content !== 'string') throw invalid('Unsupported streamed content shape.')
        choice.message.content = (choice.message.content ?? '') + delta.content
        if (choice.index === 0 && delta.content) await onDelta({ type: 'content', text: delta.content })
      }
      // Refusal stays private; provider reasoning is retained for the final parser and also
      // published fragment by fragment so the live stream can show it before the answer text.
      for (const field of ['reasoning_content', 'reasoning', 'refusal']) {
        if (delta[field] === undefined || delta[field] === null) continue
        if (typeof delta[field] !== 'string') throw invalid('Unsupported private provider delta shape.')
        choice.message[field] = (choice.message[field] ?? '') + delta[field]
        if (field !== 'refusal' && choice.index === 0 && delta[field]) {
          await onDelta({ type: 'reasoning', text: delta[field] })
        }
      }
      if (delta.tool_calls !== undefined) {
        if (!Array.isArray(delta.tool_calls)) throw invalid('Provider tool deltas must be an array.')
        const choiceTools = tools.get(choice.index) ?? new Map<number, Record<string, any>>()
        tools.set(choice.index, choiceTools)
        const pieces = toolDeltas.get(choice.index) ?? []
        toolDeltas.set(choice.index, pieces)
        for (const fragment of delta.tool_calls) {
          const toolDelta = responseRecord(fragment)
          const toolIndex = toolDelta?.index
          if (!toolDelta || !Number.isSafeInteger(toolIndex) || Number(toolIndex) < 0) {
            throw invalid('Invalid streamed tool index.')
          }
          // Kept beside the call, never in it: whoever finds its arguments broken can see how they came.
          pieces.push(fragment)
          const call = choiceTools.get(Number(toolIndex)) ??
            Object.defineProperty({ type: 'function', id: '', function: { name: '', arguments: '' } }, 'raw_tool_deltas', { value: pieces, enumerable: false })
          if (toolDelta.type !== undefined && toolDelta.type !== 'function') throw invalid('Unsupported streamed tool type.')
          const fn = toolDelta.function === undefined ? {} : responseRecord(toolDelta.function)
          if (!fn || [toolDelta.id, fn.name, fn.arguments].some(value => value !== undefined && typeof value !== 'string')) {
            throw invalid('Invalid streamed tool fragment.')
          }
          if (typeof toolDelta.id === 'string') call.id += toolDelta.id
          if (typeof fn.name === 'string') call.function.name += fn.name
          if (typeof fn.arguments === 'string') call.function.arguments += fn.arguments
          choiceTools.set(Number(toolIndex), call)
          choice.message.tool_calls = [...choiceTools.entries()].sort(([a], [b]) => a - b).map(([, value]) => value)
          if (choice.index === 0) await onDelta({ type: 'tool_call', index: Number(toolIndex),
            ...(typeof toolDelta.id === 'string' ? { id: toolDelta.id } : {}),
            ...(typeof fn.name === 'string' ? { name: fn.name } : {}),
            ...(typeof fn.arguments === 'string' ? { arguments: fn.arguments } : {}),
          })
        }
      }
      if (source.finish_reason !== undefined && source.finish_reason !== null) {
        if (typeof source.finish_reason !== 'string' || !source.finish_reason) throw invalid('Invalid stream finish reason.')
        choice.finish_reason = source.finish_reason
      }
    }
  }
  try {
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
      throw invalid('Provider did not return an event stream.')
    }
    reader = response.body.getReader()
    await onDelta({ type: 'start', attemptId })
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = '', dataLines: string[] = []
    const consumeLines = async (flush = false) => {
      for (;;) {
        const end = buffer.search(/[\r\n]/)
        if (end < 0 || (!flush && end === buffer.length - 1 && buffer[end] === '\r')) break
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + (buffer[end] === '\r' && buffer[end + 1] === '\n' ? 2 : 1))
        if (!line) {
          const data = dataLines.join('\n'); dataLines = []
          await consumeEvent(data)
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''))
        }
        // Other SSE fields/comments are protocol metadata, never model content.
      }
    }
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try { chunk = await reader.read() }
      catch (error) {
        const classification = classifyAttemptError(error)
        const identity = providerPayloadErrorIdentity(error)
        console.warn('[provider-stream-body-failed]', {
          attempt_id: attemptId, error_class: safeProviderIdentifier(identity.errorClass, 100),
          error_code: safeProviderIdentifier(identity.errorCode, 100),
        })
        // Local byte/policy limits are not a remote transport interruption. Preserve their
        // exact class/code so they cannot be retried as if another paid request fixes a guard.
        if (error instanceof ProviderEgressError || classification.terminalStatus === 'cancelled' ||
            classification.terminalStatus === 'timed_out') throw error
        throw new ProviderStreamInterruptedError(error)
      }
      if (chunk.done) break
      if (chunk.value.byteLength > 0) firstChunkMs ??= elapsedMs()
      buffer += decoder.decode(chunk.value, { stream: true })
      await consumeLines()
    }
    try {
      buffer += decoder.decode()
      await consumeLines(true)
      if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).replace(/^ /, ''))
      if (dataLines.length) await consumeEvent(dataLines.join('\n'))
    } catch (error) {
      // A JSON event cut off at EOF is transport loss; a complete malformed frame above is not.
      if (!done && error instanceof ProviderCallError &&
          (error as ProviderCallError & { streamEventJsonInvalid?: boolean }).streamEventJsonInvalid) {
        throw new ProviderStreamInterruptedError(error)
      }
      throw error
    }
    if (!done) {
      throw new ProviderStreamInterruptedError(new Error('Provider stream ended without a complete finish marker.'))
    }
    // An explicit terminal marker with malformed/missing choices is a completed bad response,
    // not transport loss. It must not enter the network-recovery/fallback exception.
    if (!choices.has(0) || [...choices.values()].some(choice => choice.finish_reason === null)) {
      throw invalid('Provider completed a stream without a finished choice.')
    }
    const usage = parseProviderUsage(payload)
    if (usage.normalized.inputTokens === undefined || usage.normalized.outputTokens === undefined) {
      throw invalid('Provider stream ended without terminal token usage.')
    }
    return { payload, completed: true, firstChunkMs }
  } catch (error) {
    // Cancellation propagates through the protected body to release its socket/deadline owner.
    try { await reader?.cancel(error) } catch { /* Preserve the original stream failure. */ }
    if (!reader) try { await response.body?.cancel(error) } catch { /* Same failure precedence. */ }
    return { payload, completed: false, firstChunkMs, error }
  } finally {
    reader?.releaseLock()
  }
}

/** A rejected input, never a generic 400, bad output limit, auth or rate-limit failure. */
export function isProviderContextCapacityRejection(error: unknown): boolean {
  if (!(error instanceof ProviderCallError) || error.code !== 'PROVIDER_HTTP_ERROR' || error.httpStatus !== 400) return false
  const detail = (error as ProviderCallError & { providerDetail?: { errorStatus?: unknown; message?: unknown } }).providerDetail
  if (!detail || typeof detail.errorStatus !== 'string') return false
  if (detail.errorStatus === 'context_length_exceeded') return true
  if (typeof detail.message !== 'string') return false
  // Claude reports a prompt larger than its context even on versions that accept a combined
  // input/output budget. Gemini also distinguishes input length from other invalid arguments.
  if (detail.errorStatus === 'invalid_request_error') {
    if (/^prompt is too long\.?$/i.test(detail.message)) return true
    const claudeWindow = /^prompt is too long: ([1-9][0-9]*) tokens > ([1-9][0-9]*) maximum\.?$/i.exec(detail.message)
    if (claudeWindow && Number(claudeWindow[1]) > Number(claudeWindow[2])) return true
  }
  if (detail.errorStatus === 'INVALID_ARGUMENT' &&
      /^(?:The )?input token count(?: \([1-9][0-9]*\))? exceeds the maximum number of tokens allowed(?: \([1-9][0-9]*\)| [1-9][0-9]*| for this model)?\.(?: Please adjust your prompt and try again\.)?$/i.test(detail.message)) return true
  // DeepSeek reports a rejected combined input/output window as invalid_request_error.
  // Match its complete measured wire diagnostic and arithmetic, never a generic 400 or
  // a malformed output option. The existing frozen-Chat owner then compacts and retries
  // the SAME configured model instead of treating capacity as provider failover.
  if (detail.errorStatus === 'invalid_request_error') {
    const match = /^This model's maximum context length is ([1-9][0-9]*) tokens\. However, you requested ([1-9][0-9]*) tokens \(([0-9]+) in the messages, ([0-9]+) in the completion\)\. Please reduce the length of the messages or completion\.(?: \(request_id: [A-Za-z0-9_-]+\))?$/.exec(detail.message)
    if (match) {
      const [limit, total, messages, completion] = match.slice(1).map(Number)
      if ([limit, total, messages, completion].every(Number.isSafeInteger) &&
          total! > limit! && messages! + completion! === total) return true
    }
  }
  // Alibaba's documented input-length error. The code is also used for malformed multimodal
  // inputs, so ONLY the complete documented message disambiguates it. Read 2026-10-21:
  // https://www.alibabacloud.com/help/en/model-studio/error-code
  return ['InvalidParameter', 'InternalError.Algo.InvalidParameter', 'invalid_parameter_error'].includes(detail.errorStatus) &&
    /^Range of input length should be \[1, [1-9][0-9]*\]$/.test(detail.message)
}

/**
 * Exactly one automatic second try, and never a third.
 *
 * A known provider 5xx or unpublished broken stream earns this retry. A completion timeout is terminal for this
 * logical call: repeating it would spend the same work twice after its chosen ceiling.
 */
export const PROVIDER_MAX_AUTOMATIC_RETRIES = 1

/** Protocols served by the existing event-stream decoder; request builders share this limit. */
export const PROVIDER_RESPONSE_STREAMING_PROTOCOLS: ReadonlySet<string> = new Set([
  'openai_chat_completions', 'deepseek_chat_completions', 'openrouter_chat_completions', 'zai_chat_completions',
])

/**
 * Which provider failures earn the one automatic retry.
 *
 * Only 5xx failures, empty completion envelopes without usage, and typed stream transport loss
 * before public delivery: a generation timeout
 * must not repeat the same paid request or switch
 * models. Everything else is excluded by design and by name:
 *
 * - 4xx is a statement about the request. Re-sending an identical request that was already refused
 *   burns budget to be refused again.
 * - `PROVIDER_ATTEMPT_DUPLICATE` means the idempotency key was already used; a retry is precisely
 *   the thing it exists to stop.
 * - `PROVIDER_CANCELLED` was somebody's decision. Retrying overrides it.
 * - `PROVIDER_RESPONSE_INVALID` and `PROVIDER_DELIVERY_UNKNOWN` may already have been delivered and
 *   billed. Retrying an unknown-delivery attempt is how one question becomes two answers.
 */
export function isAutomaticallyRetryableProviderError(error: unknown): boolean {
  // This typed failure means the response transport broke, not that the model's JSON failed.
  // call() checks cancellation, public visibility and delivery uncertainty BEFORE this predicate.
  if (error instanceof ProviderStreamInterruptedError) return true
  if (!(error instanceof ProviderCallError)) return false
  if (error.code === 'PROVIDER_EMPTY_COMPLETION') return true
  if (error.code === 'PROVIDER_HTTP_ERROR') {
    return (
      typeof error.httpStatus === 'number' && error.httpStatus >= 500 && error.httpStatus <= 599
    )
  }
  // A provider content inspection that arrived as an SSE error event is not the model's own
  // malformed output: repeating the same input once on the same binding is the measured remedy.
  if (error.code === 'PROVIDER_RESPONSE_INVALID' &&
      isProviderContentInspectionFailure(error.providerDetail)) return true
  return false
}

/**
 * Which failures a *different model* is allowed to answer instead.
 *
 * This is a wider door than the retry, and deliberately so: the retry asks the same binding the
 * same question again, so it only makes sense when the first ask produced no answer at all. A
 * failover asks a different binding, which is worth doing precisely in the cases a repeat is
 * pointless, such as a primary with no usable credential, no remaining credit, or an
 * explicit provider content inspection rejection.
 *
 * Everything else stays put, and the list below is what that silently covers:
 *
 * - A cancellation was somebody's decision, and a failover overrides it just as a retry would.
 * - `PROVIDER_ATTEMPT_DUPLICATE` is the idempotency guard doing its job.
 * - A dropped socket stays refused, unlike a connection that was never opened (`neverConnected`). A typed interrupted SSE response is admitted
 *   only after call() proves no text was made public, or through its existing exact-prefix recovery.
 *   Other socket errors arrive carrying their own code, not a tidy
 *   `PROVIDER_DELIVERY_UNKNOWN`, which is precisely why this is an allow-list.
 * - An empty completion envelope without usage produced no model output, like a 5xx; it uses
 *   this same bounded policy instead of consuming a caller's content repair.
 * - Schema validation failures in the model's own output never trigger failover.
 * - `PROVIDER_EGRESS_RESPONSE_TOO_LARGE` means the request was sent and billed; only the response
 *   was refused.
 * - Budget refusals are not a routing problem. Failing over would spend more of a budget that has
 *   already been refused.
 */
export function isFailoverEligibleProviderError(error: unknown, provider = ''): boolean {
  // Reuse the last actual 429's decision, without broadening the fallback chain.
  if (error instanceof ProviderCallError && error.code === ROUTE_BYPASSED_429_COOLDOWN && error.route429Cooldown)
    return error.route429Cooldown.fallbackEligible
  // A privately buffered incomplete stream has delivered no answer. After its one retry,
  // the configured fallback may answer; a public prefix still goes through its existing fence.
  if (error instanceof ProviderStreamInterruptedError) return true
  // A missing or unusable credential for the primary model is thrown before any attempt row
  // exists, so nothing was sent and nothing was billed. A second attempt against the same
  // binding cannot succeed; a different one might.
  if (error instanceof AIModelRuntimeConfigurationError) return error.code === 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'
  if (!(error instanceof ProviderCallError)) return false
  if (isProviderContentInspectionFailure(error.providerDetail)) return true
  // Frozen Chat also owns its explicit immutable-segment capacity-recovery boundary.
  if (error.chatCapacityRecovery && isProviderContextCapacityRejection(error)) return false

  // An allow-list, deliberately, because the safe default here is to stay put.
  //
  // A delivery-unknown failure does not arrive carrying `PROVIDER_DELIVERY_UNKNOWN`: the
  // dispatcher rethrows `classifyAttemptError`'s `errorCode`, which for a dropped socket is
  // whatever the socket reported — ECONNRESET, EPIPE, UND_ERR_SOCKET. A deny-list ending in
  // `default: true` therefore fails over on exactly the failures that may already have been
  // delivered and billed, which is how one question becomes two answers. Anything not known
  // to have produced no answer is refused instead.
  // A server-side binding mismatch is a preparation defect, not a provider outage.
  if (error.code === 'PROVIDER_MODEL_BINDING_MISMATCH') return false
  if (error.code === 'PROVIDER_EMPTY_COMPLETION') return true
  if (error.code === 'PROVIDER_HTTP_ERROR') {
    const detail = error.providerDetail
    return Boolean(billingRejection(provider, error.httpStatus, detail)) ||
      error.httpStatus === 401 || error.httpStatus === 403 ||
      (typeof error.httpStatus === 'number' && error.httpStatus >= 500 && error.httpStatus <= 599) ||
      (error.httpStatus === 429 && classifyProviderKeyIssue({ httpStatus: 429, detail })?.reason === 'PROVIDER_QUOTA_EXHAUSTED')
  }
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code)) return true
  return neverConnected(error)
}

/** What the caller is told when the failover is issued, so the turn can show it. */
export interface ProviderFailoverInfo {
  primaryModel: string
  fallbackModel: string
  /** The primary's terminal error code, e.g. `PROVIDER_TIMEOUT`. */
  reason: string
  httpStatus: number | null
  primaryErrorMessage: string
}

/**
 * One alternate binding to try when the primary model's call has failed terminally.
 *
 * `buildRequest` is a thunk because the fallback may speak a different protocol than the primary,
 * and only the caller holds the adapter that can build its request. It is invoked at most once,
 * and only after the primary has actually failed, so a turn that succeeds pays nothing for having
 * a fallback configured.
 */
export interface ProviderFailoverPlan {
  fallbackModel: string
  buildRequest: () => Promise<ProviderRequest> | ProviderRequest
  /** Invoked when the failover is issued, before the fallback attempt is made. */
  onFailover?: (info: ProviderFailoverInfo) => Promise<void> | void
}

/**
 * Raised when the primary failed and the fallback failed too. Both failures are named, because
 * "the fallback did not work either" is not an answer anybody can act on.
 */
export class ProviderFailoverError extends Error {
  readonly code = 'PROVIDER_FAILOVER_EXHAUSTED'
  readonly provider_failure: ProviderFailure | null

  constructor(
    readonly primaryModel: string,
    readonly fallbackModel: string,
    readonly primaryError: unknown,
    readonly fallbackError: unknown,
    primaryProvider = '',
    fallbackProvider = ''
  ) {
    // `cause` carries the fallback failure so callers that walk the cause chain still find
    // what they are looking for. findAIBudgetExceededError does exactly that, and without
    // this a budget denial on the fallback attempt would be masked and the 429 contract lost.
    super(
      `Both models failed. Primary "${primaryModel}": ${describeProviderError(primaryError)}. ` +
        `Fallback "${fallbackModel}": ${describeProviderError(fallbackError)}.`,
      { cause: fallbackError }
    )
    this.name = 'ProviderFailoverError'
    // The person asked the primary, so the primary's reason is the one to show. A remembered
    // rejection of the alternate route must not overwrite it.
    this.provider_failure = classifyProviderFailure(primaryError, primaryProvider) ??
      classifyProviderFailure(fallbackError, fallbackProvider)
  }
}

function describeProviderError(error: unknown): string {
  if (error instanceof ProviderCallError) {
    return error.httpStatus
      ? `${error.code} (HTTP ${error.httpStatus}) ${error.message}`
      : `${error.code} ${error.message}`
  }
  if (error instanceof Error) return `${error.name} ${error.message}`
  return String(error)
}

/** Carries the attempt chain across the retry so the second row points at the first. */
interface ProviderAttemptChain {
  /** 0 for the first physical attempt, 1 for the automatic retry. */
  sequence: number
  /**
   * Which binding the current attempt belongs to. Once this is `fallback` there is no further
   * retry and no second failover: the fallback gets exactly one attempt.
   */
  kind: 'primary' | 'fallback'
  previousAttemptId: string | null
  /** Set while the primary is a model on the operator's own server. */
  localPrimary?: Omit<ProviderFailureObservation, 'error'>
  /** Its last failure. Reported once the call has ended. */
  localFailure?: ProviderFailureObservation
  /** Where the text went after that failure. */
  localFallback?: LocalModelFallback
}

/** Codes that prove the text never reached the other side. Anything else is not claimed to be proof. */
const NOT_DELIVERED: ReadonlySet<string> = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'PROVIDER_MODEL_BINDING_MISMATCH', 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
  'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE', 'PROVIDER_EGRESS_POLICY_REQUIRED', 'PROVIDER_EGRESS_POLICY_MISMATCH',
  'PROVIDER_EGRESS_BUDGET_REQUIRED', 'PROVIDER_CAPACITY_TIMEOUT', 'AI_BUDGET_EXCEEDED',
  'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED', ROUTE_BYPASSED_429_COOLDOWN])

function deliveredTo(error: unknown): LocalModelFallback['delivered'] {
  if (error instanceof ProviderStreamInterruptedError) return 'yes'
  const { code, httpStatus } = (error ?? {}) as { code?: unknown; httpStatus?: unknown }
  if (typeof httpStatus === 'number' || code === 'PROVIDER_EMPTY_COMPLETION' || code === 'PROVIDER_RESPONSE_INVALID') return 'yes'
  return neverConnected(error) || (typeof code === 'string' && NOT_DELIVERED.has(code)) ? 'no' : 'maybe'
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

export function isActivatedCatalogModelMissingPrice(input: {
  selectionModel?: string | null
  catalogPricingKnown?: boolean
  missingPriceCoverage: boolean
}): boolean {
  return Boolean(input.selectionModel) &&
    (input.catalogPricingKnown === false || input.missingPriceCoverage)
}

export function defaultBaseUrl(provider: string): string {
  switch (provider) {
    case 'typesafe':
      return 'https://api.typesafe.ai/v1'
    case 'deepseek':
      return 'https://api.deepseek.com'
    case 'zai':
      return 'https://api.z.ai/api/paas/v4'
    case 'openrouter':
      return 'https://openrouter.ai/api/v1'
    case 'anthropic':
      return 'https://api.anthropic.com/v1'
    // Google documents this as the OpenAI-compatible base URL:
    // https://ai.google.dev/gemini-api/docs/openai (read 2026-10-21).
    case 'google':
      return 'https://generativelanguage.googleapis.com/v1beta/openai'
    // Only a fallback: a Qwen credential always carries its own regional
    // compatible-mode base URL, and that one wins.
    case 'qwen':
      return 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
    case 'openai':
    default:
      return 'https://api.openai.com/v1'
  }
}

function endpointFor(request: ProviderRequest): string {
  switch (request.protocol) {
    case 'typesafe_systemone':
      return '/systemone'
    case 'openai_responses':
      return '/responses'
    case 'anthropic_messages':
      return '/messages'
    case 'openai_chat_completions':
    case 'openrouter_chat_completions':
    case 'deepseek_chat_completions':
    case 'zai_chat_completions':
    default:
      return '/chat/completions'
  }
}

/** A non-reversible endpoint identifier; credentials, query parameters, and URL text are not stored. */
export function providerEndpointFingerprint(rawUrl: string): string {
  const url = new URL(rawUrl)
  const port =
    url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '')
  const canonical = `${url.protocol}//${url.hostname.toLowerCase()}:${port}${url.pathname}`
  return createHash('sha256').update(canonical).digest('hex')
}

function safeContextIdentifier(value: unknown): string | null {
  return safeProviderIdentifier(value, 200)
}

function safeUuid(value: unknown): string | null {
  const identifier = safeContextIdentifier(value)
  return identifier && UUID_PATTERN.test(identifier) ? identifier : null
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function metadataIdentifier(metadata: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = safeContextIdentifier(metadata[key])
    if (value) return value
  }
  return null
}

function metadataInteger(metadata: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = nonNegativeInteger(metadata[key])
    if (value !== null) return value
  }
  return null
}

function responseRecord(payload: unknown): Record<string, unknown> | null {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null
}

function providerErrorIdentity(payload: unknown): { type: string | null; code: string | null } {
  const error = responseRecord(responseRecord(payload)?.error)
  return {
    type: safeProviderIdentifier(error?.type, 100),
    code: safeProviderIdentifier(error?.code, 100),
  }
}

/** Only protocol field names and fixed reasons may escape a provider's untrusted error body. */
function providerParameterDiagnostic(payload: unknown): {
  parameter: string | null
  reason: 'parameter_rejected' | 'forced_tool_choice_with_thinking' |
    'thinking_requires_streaming' | 'unidentified_rejection'
} {
  const error = responseRecord(responseRecord(payload)?.error)
  const parameters = [
    'tool_choice', 'enable_thinking', 'response_format', 'max_tokens', 'max_completion_tokens',
    'temperature', 'top_p', 'parallel_tool_calls', 'thinking_budget', 'preserve_thinking',
  ]
  const parameter = typeof error?.param === 'string' && parameters.includes(error.param)
    ? error.param : null
  // Exact documented messages only: never copy a quoted value, name, URL or message fragment.
  const message = typeof error?.message === 'string' ? error.message.trim().replace(/\.$/, '') : ''
  if ((!parameter || parameter === 'tool_choice') && message ===
      'The tool_choice parameter does not support being set to required or object in thinking mode') {
    return {parameter: 'tool_choice', reason: 'forced_tool_choice_with_thinking'}
  }
  if ((!parameter || parameter === 'enable_thinking') && [
    'parameter.enable_thinking must be set to false for non-streaming calls',
    'parameter.enable_thinking only support stream call',
  ].includes(message)) {
    return {parameter: 'enable_thinking', reason: 'thinking_requires_streaming'}
  }
  return {parameter, reason: parameter ? 'parameter_rejected' : 'unidentified_rejection'}
}

function providerRequestId(response: Response, payload: unknown): string | null {
  for (const header of [
    'x-request-id',
    'request-id',
    'openai-request-id',
    'anthropic-request-id',
  ]) {
    const value = safeProviderIdentifier(response.headers.get(header), 200)
    if (value) return value
  }
  return safeProviderIdentifier(responseRecord(payload)?.id, 200)
}

function classifyAttemptError(error: unknown): ClassifiedAttemptError {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null
  const name = safeProviderIdentifier(record?.name, 100) || 'Error'
  const suppliedCode = safeProviderIdentifier(record?.code, 100)

  if (suppliedCode === 'PROVIDER_CANCELLED' || name === 'ProviderCancelledError') {
    return { terminalStatus: 'cancelled', errorClass: name, errorCode: 'PROVIDER_CANCELLED' }
  }
  if (suppliedCode === 'PROVIDER_CANCELLED_BEFORE_TRANSPORT') {
    return { terminalStatus: 'cancelled', errorClass: name, errorCode: suppliedCode }
  }
  if (suppliedCode === 'PROVIDER_EGRESS_STREAM_SILENCE') {
    return { terminalStatus: 'timed_out', errorClass: name, errorCode: suppliedCode }
  }
  if (
    suppliedCode === 'PROVIDER_TIMEOUT' ||
    suppliedCode === 'PROVIDER_EGRESS_TIMEOUT' ||
    suppliedCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    name === 'AbortError' ||
    name === 'TimeoutError'
  ) {
    return { terminalStatus: 'timed_out', errorClass: name, errorCode: 'PROVIDER_TIMEOUT' }
  }
  if (error instanceof ProviderEgressError) {
    return {
      terminalStatus: 'failed',
      errorClass: 'ProviderEgressError',
      errorCode: safeProviderIdentifier(error.code, 100) || 'PROVIDER_EGRESS_BLOCKED',
    }
  }
  return {
    terminalStatus: 'unknown',
    errorClass: name,
    errorCode: suppliedCode || 'PROVIDER_DELIVERY_UNKNOWN',
  }
}

function requestMaxOutputTokens(request: ProviderRequest): number | null {
  return (
    nonNegativeInteger(request.request.max_output_tokens) ??
    nonNegativeInteger(request.request.max_completion_tokens) ??
    nonNegativeInteger(request.request.max_tokens)
  )
}

export class ProviderClientDispatcher {
  private readonly credentialResolver: CredentialResolver
  private readonly egressPolicyResolver: NonNullable<
    ProviderClientDispatcherDependencies['egressPolicyResolver']
  >
  private readonly fetchProvider: NonNullable<ProviderClientDispatcherDependencies['fetchProvider']>
  private readonly runtimeIdentity: NonNullable<
    ProviderClientDispatcherDependencies['runtimeIdentity']
  >
  private readonly now: () => Date
  private readonly newAttemptId: () => string
  private readonly budgetRequired: () => boolean
  private ledgerInstance?: ProviderAttemptLedger
  private budgetInstance?: AIBudgetReservationBoundary
  private capacityAdmissionInstance?: ProviderCapacityAdmissionBoundary
  private billingMemoryInstance?: ProviderBillingMemory | null
  private readonly route429Cooldown: ProviderRoute429Cooldown

  constructor(private readonly dependencies: ProviderClientDispatcherDependencies = {}) {
    this.credentialResolver = dependencies.credentialResolver ?? aiModelRuntimeResolver
    this.egressPolicyResolver = dependencies.egressPolicyResolver ?? providerEgressPolicyService
    this.fetchProvider = dependencies.fetchProvider ?? providerFetch
    this.runtimeIdentity = dependencies.runtimeIdentity ?? getCapturedRootManagedRuntimeIdentity
    this.now = dependencies.now ?? (() => new Date())
    this.newAttemptId = dependencies.newAttemptId ?? randomUUID
    this.budgetRequired = dependencies.budgetRequired ?? isAIProviderBudgetRequired
    this.ledgerInstance = dependencies.ledger
    this.budgetInstance = dependencies.budget
    this.capacityAdmissionInstance = dependencies.capacityAdmission
    this.billingMemoryInstance = dependencies.billingMemory
    this.route429Cooldown = dependencies.route429Cooldown ?? providerRoute429Cooldown
  }

  private billingMemory(): ProviderBillingMemory | null {
    if (this.billingMemoryInstance === undefined) this.billingMemoryInstance = createProviderBillingMemory(
      this.runtimeIdentity().runtimeEnvironment ?? 'unknown')
    return this.billingMemoryInstance
  }

  private ledger(): ProviderAttemptLedger {
    if (!this.ledgerInstance) {
      this.ledgerInstance = new KyselyProviderAttemptLedger(getDatabase())
    }
    return this.ledgerInstance
  }

  private budget(): AIBudgetReservationBoundary {
    if (!this.budgetInstance) {
      this.budgetInstance = new AIBudgetReservationService(getDatabase())
    }
    return this.budgetInstance
  }

  private capacityAdmission(): ProviderCapacityAdmissionBoundary {
    if (!this.capacityAdmissionInstance) {
      // Preserve the existing foreground chat worker's entire capacity while the current
      // two-slot WorkPlanner coordinator (and other background model work) is busy.
      const foregroundSlots = getAiEmployeeChatRuntimeLimits().workerConcurrency
      this.capacityAdmissionInstance = createProviderCapacityAdmission({
        total: foregroundSlots + 2,
        background: 2,
      })
    }
    return this.capacityAdmissionInstance
  }

  private async finishWithUnknownFallback(input: {
    outcome: Parameters<ProviderAttemptLedger['finish']>[0]
    observedAt: Date
  }): Promise<void> {
    try {
      await this.ledger().finish(input.outcome)
    } catch (ledgerError) {
      try {
        await this.budget().retainUnknownLiability({
          tenantId: input.outcome.tenantId,
          attemptId: input.outcome.attemptId,
          reasonCode: 'terminal_ledger_persistence_failed',
          observedAt: input.observedAt,
        })
      } catch (budgetError) {
        throw new AggregateError(
          [ledgerError, budgetError],
          'Terminal ledger and budget liability persistence failed'
        )
      }
      throw ledgerError
    }
  }

  private async settleWithUnknownFallback(
    input: Parameters<AIBudgetReservationBoundary['settleActual']>[0]
  ): Promise<void> {
    try {
      await this.budget().settleActual(input)
    } catch (settlementError) {
      try {
        await this.budget().retainUnknownLiability({
          tenantId: input.tenantId,
          attemptId: input.attemptId,
          reasonCode: 'budget_settlement_failed',
          observedAt: input.observedAt,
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

  /** The committed outcome + reservation are the existing Heartbeat settlement outbox. */
  private startRecoverableSettlement(
    input: Parameters<AIBudgetReservationBoundary['settleActual']>[0]
  ): void {
    const scope = new DatabaseConnectionScope()
    void scope.run(async () => {
      try {
        await this.settleWithUnknownFallback(input)
      } finally {
        await scope.close()
      }
    }).catch((error: unknown) => {
      // The reservation is not released on failure. Existing maintenance reconstructs actual
      // usage from the durable outcome and retries its idempotent settlement. Never log payloads.
      console.error('[ai-budget] Deferred settlement retained for recovery', {
        event: 'ai_budget.deferred_settlement_failed',
        tenant_id: input.tenantId,
        attempt_id: input.attemptId,
        error_class: error instanceof AggregateError ? 'AggregateError'
          : error instanceof Error ? error.name : 'UnknownError',
      })
    })
  }

  /**
   * One logical model call, which is one physical attempt plus at most one automatic retry.
   *
   * The retry lives here rather than above the gateway because this is the only layer that owns
   * provider-attempt identity: each try gets its own attempt row, its own derived idempotency key
   * and its own budget lifecycle, and the second row points at the first through
   * `parentAttemptId`. A retry bolted on higher up would either reuse the idempotency key — which
   * this class refuses by design — or lose the link between the two rows.
   */
  async call(input: {
    signal?: AbortSignal
    beforeTransport?: () => void
    onTransportStarted?: () => void
    providerRequest: ProviderRequest
    runtime_context: SaraToolRuntimeContext
    /**
     * Optional alternate binding. When the primary has failed terminally and the failure is one a
     * different model could plausibly answer, exactly one attempt is made against this plan.
     */
    failover?: ProviderFailoverPlan
    /** Server-only delivery boundary. Successful transport is settled even if delivery fails. */
    onResponseReady?: (payload: unknown) => Promise<void>
    /**
     * Server-only post-final handoff for settlement already recoverable from outcome/reservation.
     * Return true only after accepting startOnce; absent/false/throw keeps immediate background
     * settlement. The callback and starter are never serialized into the provider request.
     */
    onRecoverableSettlementReady?: (startOnce: () => void) => boolean
    /** Server-only. Holds a settlement that recovery can already replay, until work the user waits for is done. */
    beforeSettlement?: () => Promise<void>
    onStreamDelta?: ProviderStreamDeltaHandler
    /** Last authority check of the caller, awaited before every physical send. */
    beforeSend?: () => Promise<void>
    /**
     * The caller's own check of its source: NoAI, deleted, access. The caller ran it before the first send. A retry or
     * a fallback can follow minutes later, so it runs again right before each of them, and throws to refuse.
     */
    recheckSource?: () => Promise<void>
    visibleReplyRecovery?: ProviderVisibleReplyRecovery
  }): Promise<unknown> {
    // A plain or SDK caller of a released local model names it by its selection id, the only name that
    // carries the exact credential. The wire and the usage log get the server's own model name.
    const named = input.providerRequest.selection_model || typeof input.providerRequest.request.model !== 'string'
      ? null : parseChatModelSelection(input.providerRequest.request.model)
    if (named) {
      input.providerRequest.selection_model = named.selectionModel
      input.providerRequest.request = { ...input.providerRequest.request, model: named.nativeModel }
    }
    const timing = this.gatewayTimingPrefix(input.runtime_context)
    markStepTiming(`${timing}.call_entry_offset_ms`)
    const scope = getChatTurnSnapshotScope()
    const context = input.runtime_context
    const workload = context.metadata?.workload
    const dispatch = (request: typeof input) =>
      withIdleDatabaseConnectionsReleased(() => this.callWithReleasedIdleLeases(request), timing)
    if (!scope?.preparationGuard || !scope.turnId || context.run_id || typeof workload !== 'string' ||
        scope.tenantId !== context.tenant_id || scope.threadId !== context.thread_id ||
        (context.metadata?.chat_turn_id && context.metadata.chat_turn_id !== scope.turnId)) return dispatch(input)
    return scope.preparationGuard(workload, input.signal, (signal, started) => dispatch({
      ...input, signal, onTransportStarted: started
        ? () => { started(); input.onTransportStarted?.() } : input.onTransportStarted,
    }))
  }

  private gatewayTimingPrefix(context: SaraToolRuntimeContext): string {
    // Lease gauges and physical attempts must use the same workload attribution.
    // Jev runs beside context loading; it is not a MAIN attempt.
    return context.metadata?.workload === 'chat.utility' ? 'turn.gateway.utility'
      : context.runtime_key === 'canonical_agent.chat' ? 'turn.gateway.main' : 'turn.gateway.other'
  }

  /**
   * A released local model runs under the provider name `openai`. It has no bill with OpenAI, so it neither
   * reads nor writes what SARA remembers about OpenAI's. Whatever cannot be resolved is not OpenAI either.
   */
  private async isLocalRoute(request: ProviderRequest, context: SaraToolRuntimeContext): Promise<boolean> {
    if (process.env.SARA_DEPLOYMENT_MODE !== 'foss' || request.provider !== 'openai' || !request.selection_model) return false
    return this.credentialResolver.resolveCredentialForModel({ userId: context.user_id ?? null, tenantId: context.tenant_id,
      ...(context.user_id ? {} : { agentId: context.agent_id }), model: request.selection_model, credentialMode: 'transport' })
      .then(runtime => Boolean(runtime.approvedEndpointMode), () => true)
  }

  /** A local failure waits for the end of the call: only then is it known where the text went. */
  private async reportFailure(chain: ProviderAttemptChain, observation: ProviderFailureObservation): Promise<void> {
    if (!observation.localModel) return emitProviderFailure(observation)
    await attachProviderFailure(observation)
    if (chain.kind === 'primary') chain.localFailure = observation
  }

  private async callWithReleasedIdleLeases(input: Parameters<ProviderClientDispatcher['call']>[0]): Promise<unknown> {
    input.signal?.throwIfAborted()
    let visible = false
    let recoveryPrefix: string | null = null
    const onStreamDelta: ProviderStreamDeltaHandler | undefined = input.onStreamDelta
      ? async delta => {
          try {
            const released = await input.onStreamDelta!(delta)
            if (delta.type !== 'start' && released === true) visible = true
            return released
          } catch (error) {
            // The consumer may have committed text before its final notification failed.
            if (error instanceof ProviderVisiblePartialError) visible = true
            throw error
          }
        } : undefined
    const chain: ProviderAttemptChain = { sequence: 0, kind: 'primary', previousAttemptId: null }
    // Read once for the whole logical call so a mid-flight env change cannot give the retry a
    // different ceiling than the attempt it is retrying.
    const capacityTimeoutMs = providerCompletionTimeoutMs()
    const completionTimeoutMs = aiWorkloadCompletionTimeoutMs({
      workload: metadataIdentifier(input.runtime_context.metadata ?? {}, 'workload'),
      runtimeKey: input.runtime_context.runtime_key,
      lane: input.runtime_context.lane,
      defaultTimeoutMs: capacityTimeoutMs,
    })

    const silenceMs = aiWorkloadStreamSilenceMs({
      workload: metadataIdentifier(input.runtime_context.metadata ?? {}, 'workload'),
      runtimeKey: input.runtime_context.runtime_key,
      lane: input.runtime_context.lane,
    })

    const primaryModel =
      typeof input.providerRequest.request.model === 'string'
        ? input.providerRequest.request.model
        : ''
    let providerRequest = input.providerRequest
    let primaryError: unknown = null
    const billingMemory = this.billingMemory()
    const tenantId = input.runtime_context.tenant_id
    const primaryProvider = input.providerRequest.provider
    const failover = input.failover
    const permitsFallback = (request: ProviderRequest) =>
      tenantId !== SARA_OWNER_TENANT_ID || request.provider !== 'deepseek' ||
      (primaryProvider === 'tokenplan' && chain.previousAttemptId !== null)
    // inspect only accepts a probe that was already claimed. Both bindings must go through
    // atomic admission first, otherwise an expired billing refusal blocks a fallback forever.
    const probes: Array<{ provider: string; token: string; heartbeat: ReturnType<typeof setInterval> }> = []
    const admitRoute = async (request: ProviderRequest) => {
      if (billingMemory && await this.isLocalRoute(request, input.runtime_context)) return undefined
      const { provider } = request
      const result = await billingMemory?.admit(tenantId, provider)
      const token = result?.probeToken
      if (token) {
        const heartbeat = setInterval(() => { void billingMemory?.renew(tenantId, provider, token) }, 15_000)
        heartbeat.unref()
        probes.push({ provider, token, heartbeat })
      }
      return result
    }
    const admission = await timeStepAwait(`${this.gatewayTimingPrefix(input.runtime_context)}.billing_memory_admit_ms`, () => admitRoute(input.providerRequest))
    let memoryRejection: BillingRejection | null = null
    let rememberedError = admission?.rejection ? rememberedBillingError(tenantId, primaryProvider, admission.rejection) : null
    let probeToken = admission?.probeToken ?? null
    const admitFallback = async (request: ProviderRequest) => {
      if (!permitsFallback(request)) return false
      const alternate = await admitRoute(request)
      if (alternate?.rejection) return false
      probeToken = alternate?.probeToken ?? null
      return true
    }
    const startFallback = (request: ProviderRequest) => {
      chain.kind = 'fallback'
      // Also a failure that no attempt reported, such as a route that is still cooling down.
      if (chain.localPrimary) chain.localFailure ??= { ...chain.localPrimary, error: primaryError }
      if (chain.localFailure) chain.localFallback = { answered: false, delivered: 'no', provider: request.provider,
        model: String(request.request.model ?? failover?.fallbackModel ?? '') }
    }
    // The caller's own refusal ends this call. No retry or other model may rescue or rename it.
    let refused = false
    const beforeSend = input.beforeSend || input.recheckSource ? async () => {
      try {
        await input.beforeSend?.()
        if (chain.sequence > 0) await input.recheckSource?.()
      } catch (error) { refused = true; throw error }
    } : undefined
    try {
      for (;;) {
        try {
          if (rememberedError) { const error = rememberedError; rememberedError = null; throw error }
          if (recoveryPrefix !== null) await input.visibleReplyRecovery!.beforeAttempt()
          const response = await this.attempt(
            { providerRequest, signal: input.signal, beforeSend, beforeTransport: input.beforeTransport, onTransportStarted: input.onTransportStarted, runtime_context: input.runtime_context, onResponseReady: input.onResponseReady,
              billingProbeToken: probeToken,
              onRecoverableSettlementReady: input.onRecoverableSettlementReady, beforeSettlement: input.beforeSettlement,
              onStreamDelta: recoveryPrefix !== null ? async () => false : onStreamDelta },
            chain,
            capacityTimeoutMs,
            completionTimeoutMs,
            silenceMs
          )
          if (recoveryPrefix !== null) {
            await input.visibleReplyRecovery!.beforeAttempt()
            try { await input.visibleReplyRecovery!.validate(response) }
            catch (error) { throw new ProviderStreamInterruptedError(error) }
          }
          if (chain.kind === 'primary') chain.localFailure = undefined // Its own repeat answered.
          else if (chain.localFallback) Object.assign(chain.localFallback, { answered: true, delivered: 'yes' })
          return response
        } catch (error) {
          if (refused) {
            chain.localFallback = undefined // It was never asked, so the notice does not name it.
            throw error
          }
          if (chain.localFallback) chain.localFallback.delivered = deliveredTo(error)
          if (chain.kind === 'primary' && error instanceof ProviderCallError && error.billingMemoryRejection) {
            memoryRejection = error.billingMemoryRejection
            // Both diagnostics readers follow this link. Budget inheritance is
            // scoped to the same request or run by the reservation authority.
            if (tenantId === SARA_OWNER_TENANT_ID && primaryProvider === 'tokenplan') {
              chain.previousAttemptId ??= safeUuid(memoryRejection.tokenPlanAttemptId)
            }
          }
          if (input.signal?.aborted) {
            if (admission?.probeToken) await billingMemory?.complete(tenantId, primaryProvider, admission.probeToken)
            throw error // Cancellation never retries or fails over.
          }
          const streamSizeLimit = (error instanceof ProviderCallError || error instanceof ProviderEgressError) &&
            error.code === 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE'
          // A local response-size ceiling is not a retryable provider failure. Keep any
          // already public prefix through the existing canonical partial-reply writer.
          if (streamSizeLimit) {
            const metrics = error instanceof ProviderEgressError ? error.responseLimit : undefined
            if (metrics) {
              recordStepTiming('provider.response_limit_bytes', metrics.limitBytes)
              recordStepTiming('provider.response_bytes_at_limit', metrics.receivedBytes)
            }
            const limitError = input.runtime_context.runtime_key === 'canonical_agent.chat' && input.runtime_context.lane === 'chat'
              ? new ProviderCallError('PROVIDER_EGRESS_RESPONSE_TOO_LARGE', MAIN_MODEL_RESPONSE_LIMIT_NOTICE)
              : error
            if (visible && input.visibleReplyRecovery) {
              const prepared = await input.visibleReplyRecovery.prepare()
              if (prepared.prefix) throw new ProviderVisiblePartialRecoveryError(prepared.prefix, limitError)
            }
            if (visible) throw new ProviderVisiblePartialError(limitError)
            throw limitError
          }
          const inspected = error instanceof ProviderCallError && isProviderContentInspectionFailure(error.providerDetail)
          // Only admitted Chat stream recovery for transport or inspection may cross visibility.
          // Callback, accounting and uncertain write failures retain their no-retry boundary.
          if (visible && recoveryPrefix === null && (error instanceof ProviderStreamInterruptedError || inspected) &&
              !input.onResponseReady && input.visibleReplyRecovery && input.runtime_context.runtime_key === 'canonical_agent.chat') {
            const prepared = await input.visibleReplyRecovery.prepare()
            if (!prepared.prefix) throw new ProviderVisiblePartialError(error)
            recoveryPrefix = prepared.prefix
            providerRequest = prepared.providerRequest
            if (!inspected && chain.kind === 'primary' && chain.sequence < PROVIDER_MAX_AUTOMATIC_RETRIES) {
              chain.sequence += 1
              continue
            }
          }
          if (recoveryPrefix !== null && (error instanceof ProviderStreamInterruptedError || streamSizeLimit || inspected ||
              (error instanceof ProviderCallError && (error as ProviderCallError & { providerResponseRejected?: boolean }).providerResponseRejected))) {
            if (chain.kind === 'fallback' || !failover ||
                (error instanceof ProviderCallError && !isFailoverEligibleProviderError(error, primaryProvider))) {
              throw new ProviderVisiblePartialRecoveryError(recoveryPrefix, error)
            }
            primaryError = error
            let fallbackRequest: ProviderRequest
            try { fallbackRequest = await failover.buildRequest() }
            catch (buildError) { throw new ProviderVisiblePartialRecoveryError(recoveryPrefix, buildError) }
            if (!(await admitFallback(fallbackRequest))) {
              throw new ProviderVisiblePartialRecoveryError(recoveryPrefix, error)
            }
            providerRequest = fallbackRequest
            startFallback(fallbackRequest)
            chain.sequence += 1
            try { await failover.onFailover?.({ primaryModel, fallbackModel: failover.fallbackModel,
              reason: inspected ? 'PROVIDER_CONTENT_INSPECTION' : 'PROVIDER_STREAM_INTERRUPTED',
              httpStatus: error instanceof ProviderCallError ? error.httpStatus ?? null : null,
              primaryErrorMessage: describeProviderError(error) }) } catch { /* Observability does not own delivery. */ }
            continue
          }
          if (error instanceof ProviderVisiblePartialError) throw error
          if (visible) throw new ProviderVisiblePartialError(error)
          if (error instanceof ProviderResponseDeliveryError) throw error
          // The fallback gets one attempt and no more: no retry of the fallback, and never a
          // second failover.
          if (chain.kind === 'fallback') {
            throw new ProviderFailoverError(
              primaryModel,
              failover?.fallbackModel ?? '',
              primaryError,
              error,
              primaryProvider,
              providerRequest.provider
            )
          }

          const chatRateLimit = input.runtime_context.runtime_key === 'canonical_agent.chat' &&
            input.runtime_context.lane === 'chat' && error instanceof ProviderCallError &&
            error.code === 'PROVIDER_HTTP_ERROR' && error.httpStatus === 429 &&
            classifyProviderKeyIssue({ httpStatus: 429, detail: error.providerDetail })?.reason === 'PROVIDER_RATE_LIMITED'
          // The measured inspection abort arrives as an SSE error event; it keeps its one repeat
          // on the same binding. A 4xx inspection refusal keeps its direct fallover.
          const inspectedStreamAbort = inspected && error instanceof ProviderCallError &&
            error.code === 'PROVIDER_RESPONSE_INVALID'
          if (
            (!inspected || inspectedStreamAbort) &&
            chain.sequence < PROVIDER_MAX_AUTOMATIC_RETRIES &&
            (chatRateLimit || isAutomaticallyRetryableProviderError(error))
          ) {
            if (chatRateLimit) await delay(Math.min(error.rateLimitRetryAfterMs ?? 2000, 10000), undefined,
              { signal: input.signal })
            chain.sequence += 1
            continue
          }

          if (admission?.probeToken && !(error instanceof ProviderCallError &&
            billingRejection(primaryProvider, error.httpStatus, error.providerDetail))) {
            await billingMemory?.complete(tenantId, primaryProvider, admission.probeToken)
          }

          if (!failover || !isFailoverEligibleProviderError(error, primaryProvider)) {
            if (chatRateLimit || inspectedStreamAbort) Object.assign(error, { provider_failure: classifyProviderFailure(error, primaryProvider) })
            throw error
          }

          primaryError = error
          // Built here rather than up front so a turn that succeeds never pays for the fallback.
          // A fallback that cannot even be built — no adapter, a disabled protocol, a missing
          // binding — must still report the primary failure it was meant to rescue.
          let fallbackRequest: ProviderRequest
          try {
            fallbackRequest = await failover.buildRequest()
          } catch (buildError) {
            throw new ProviderFailoverError(
              primaryModel,
              failover.fallbackModel,
              error,
              buildError,
              primaryProvider
            )
          }
          // Preserve the primary reason while the alternate is still billing-refused.
          if (!(await admitFallback(fallbackRequest))) {
            if (inspectedStreamAbort) Object.assign(error, { provider_failure: classifyProviderFailure(error, primaryProvider) })
            throw error
          }
          providerRequest = fallbackRequest
          startFallback(fallbackRequest)
          chain.sequence += 1
          if (memoryRejection) providerRequest.sanitized_request_summary = {
            ...providerRequest.sanitized_request_summary,
            failover_billing_memory: { primary_provider: primaryProvider, primary_model: primaryModel,
              http_status: memoryRejection.httpStatus },
          }
          // Announced before the attempt, so the turn shows the switch even if the fallback also
          // fails. A silent model swap is not acceptable. Announcing is observability: if the
          // notice cannot be written, the turn still gets its second chance.
          try {
            await failover.onFailover?.({
              primaryModel,
              fallbackModel: failover.fallbackModel,
              reason: inspected ? 'PROVIDER_CONTENT_INSPECTION' :
                error instanceof ProviderStreamInterruptedError ? 'PROVIDER_STREAM_INTERRUPTED' :
                error instanceof ProviderCallError ||
                error instanceof AIModelRuntimeConfigurationError
                  ? neverConnected(error) ? 'PROVIDER_TRANSPORT_NOT_STARTED' : error.code
                  : 'PROVIDER_UNAVAILABLE',
              httpStatus: error instanceof ProviderCallError ? error.httpStatus ?? null : null,
              primaryErrorMessage: describeProviderError(error),
            })
          } catch {
            // Intentionally swallowed: a failed progress write must not turn a recoverable turn
            // into a failed one.
          }
        }
      }
    } finally {
      if (chain.localFailure) await emitProviderFailure({ ...chain.localFailure,
        localModel: { ...chain.localFailure.localModel, fallback: chain.localFallback ?? null } })
      for (const probe of probes) clearInterval(probe.heartbeat)
      await Promise.all(probes.map(probe => billingMemory?.complete(tenantId, probe.provider, probe.token)))
    }
  }

  private async attempt(
    input: {
      signal?: AbortSignal
      beforeTransport?: () => void
      onTransportStarted?: () => void
      providerRequest: ProviderRequest
      runtime_context: SaraToolRuntimeContext
      billingProbeToken?: string | null
      onResponseReady?: (payload: unknown) => Promise<void>
      onRecoverableSettlementReady?: (startOnce: () => void) => boolean
      beforeSettlement?: () => Promise<void>
      onStreamDelta?: ProviderStreamDeltaHandler
      beforeSend?: () => Promise<void>
    },
    chain: ProviderAttemptChain,
    capacityTimeoutMs: number,
    completionTimeoutMs: number | null,
    silenceMs: number | null
  ): Promise<unknown> {
    const timing = this.gatewayTimingPrefix(input.runtime_context)
    input.signal?.throwIfAborted()
    markStepTiming(`${timing}.attempt_entry_offset_ms`)
    const requiredProviderBudget = this.budgetRequired()
    const userId = input.runtime_context.user_id
    const metadata = input.runtime_context.metadata ?? {}
    const headlessResearch =
      input.runtime_context.lane === 'research' &&
      !userId &&
      Boolean(input.runtime_context.tenant_id && input.runtime_context.agent_id) &&
      metadata.source_entity_type === 'agent_subprocess_dispatch' &&
      typeof metadata.source_entity_id === 'string' &&
      metadata.source_entity_id.length > 0 &&
      metadata.logical_request_id === `dispatch:${metadata.source_entity_id}` &&
      metadata.service_principal === `agent:${input.runtime_context.agent_id}`
    const headlessTask =
      input.runtime_context.lane === 'task' &&
      !userId &&
      Boolean(
        safeUuid(input.runtime_context.tenant_id) &&
        safeUuid(input.runtime_context.agent_id) &&
        safeUuid(input.runtime_context.run_id) &&
        safeUuid(metadata.session_id) &&
        safeUuid(metadata.source_entity_id)
      ) &&
      metadata.source_entity_type === 'task' &&
      metadata.logical_request_id ===
        `task:${metadata.source_entity_id}:run:${input.runtime_context.run_id}` &&
      metadata.service_principal === `agent:${input.runtime_context.agent_id}`
    const attributedHeadless = headlessResearch || headlessTask
    if (
      (!userId && !attributedHeadless) ||
      (userId && (input.runtime_context.lane === 'research' || Boolean(metadata.service_principal)))
    ) {
      throw new Error('Provider call requires a user or an attributed headless run.')
    }

    const model =
      typeof input.providerRequest.request.model === 'string'
        ? input.providerRequest.request.model
        : ''
    if (!model) throw new Error('Provider request is missing model.')
    const nativeQuestionCount = input.providerRequest.protocol === 'typesafe_systemone'
      ? Object.keys(responseRecord(input.providerRequest.request.questions) ?? {}).length : null
    if (nativeQuestionCount === 0 || (nativeQuestionCount !== null && (input.providerRequest.provider !== 'typesafe' || !NATIVE_JUDGMENT_RUNTIME_KEYS.includes(input.runtime_context.runtime_key ?? '')))) {
      throw new ProviderCallError('TYPESAFE_QUESTIONS_REQUIRED', 'Native intent evaluation requires the native provider and named questions.')
    }

    const capability = getProviderModelCapability({ provider: input.providerRequest.provider, model })
    const declaredSelection = input.providerRequest.selection_model?.trim() || null
    const selectionCapability = declaredSelection ? getCapabilityByModel(declaredSelection) : capability
    if (declaredSelection && (
      !selectionCapability ||
      (selectionCapability.nativeModel ?? selectionCapability.model) !== model ||
      selectionCapability.protocol !== input.providerRequest.protocol
    )) {
      throw new ProviderCallError(
        'PROVIDER_MODEL_BINDING_MISMATCH',
        'The server-selected chat model does not match the prepared provider request. No provider request was sent.'
      )
    }
    const selectionModel = declaredSelection ?? (capability?.nativeModel ? capability.model : model)
    const runtime = await timeStepAwait(`${timing}.credential_resolve_ms`, () => this.credentialResolver.resolveCredentialForModel({
      userId: userId ?? null,
      tenantId: input.runtime_context.tenant_id,
      ...(attributedHeadless ? { agentId: input.runtime_context.agent_id } : {}),
      model: selectionModel,
      credentialMode: 'transport',
      maxTokens: requestMaxOutputTokens(input.providerRequest),
      ...(nativeQuestionCount !== null ? { nativeIntentEvaluation: true, runtimeKey: input.runtime_context.runtime_key } : {}),
      ...(input.runtime_context.runtime_key === 'canonical_agent.chat' && input.runtime_context.lane === 'chat'
        ? { runtimeKey: 'canonical_agent.chat' } : {}),
    }))
    // The credential resolver may reject a stale model and select a profile fallback, or select
    // a credential for a different provider. Sending the original request with either different
    // binding would misstate provider-attributed usage and could send a key to the wrong endpoint.
    // Only an explicit, announced failover may switch bindings.
    if (
      runtime.tenant_id !== input.runtime_context.tenant_id ||
      (runtime.selection_model ?? runtime.model) !== selectionModel ||
      (selectionCapability?.nativeModel !== undefined
        ? selectionCapability.nativeModel !== model
        : runtime.model !== model) ||
      (input.providerRequest.provider === 'tokenplan' && (!capability || !runtime.baseURL || providerIdentityFromBaseUrl(runtime.baseURL) !== 'tokenplan')) ||
      runtime.provider_name.trim().toLowerCase() !==
        input.providerRequest.provider.trim().toLowerCase()
    ) {
      throw new ProviderCallError(
        'PROVIDER_MODEL_BINDING_MISMATCH',
        'The selected model or provider is unavailable: its active credential resolved a different binding. No provider request was sent.'
      )
    }
    const baseUrl = trimTrailingSlash(
      runtime.baseURL || defaultBaseUrl(input.providerRequest.provider)
    )
    const url = `${baseUrl}${endpointFor(input.providerRequest)}`
    const cooldownKey = provider429RouteKey({ tenantId: input.runtime_context.tenant_id,
      credentialId: safeUuid(runtime.credentialId),
      // Query variants are distinct routes too; retain only a one-way fingerprint.
      endpointFingerprint: createHash('sha256').update(new URL(url).toString()).digest('hex'), model })
    if (input.providerRequest.provider === 'typesafe') assertTypeSafeEndpoint(url, 'systemone')
    // Policy resolution is a control-plane check, not a physical provider attempt.
    // A lookup/parse failure therefore stops before creating an attempt row.
    const endpointMode = runtime.approvedEndpointMode ?? (runtime.authMode === 'none' ? 'local' : undefined)
    if (endpointMode && (!runtime.selection_model || input.providerRequest.provider !== 'openai' ||
        input.providerRequest.protocol !== 'openai_chat_completions')) {
      throw new ProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH', 'The model did not resolve an approved OpenAI-compatible chat binding.')
    }
    if (chain.localFallback) Object.assign(chain.localFallback, { endpoint: endpointMode ?? null, host: new URL(url).host })
    else if (endpointMode) chain.localPrimary = {
      tenantId: input.runtime_context.tenant_id, actorUserId: safeUuid(userId),
      provider: runtime.provider_name || runtime.provider, model, credentialId: safeUuid(runtime.credentialId),
      workload: metadataIdentifier(metadata, 'workload') || input.runtime_context.runtime_key || 'unknown', localModel: { mode: endpointMode } }
    const billingMemory = endpointMode ? null : this.billingMemory()
    const egressPolicy = await timeStepAwait(`${timing}.egress_policy_ms`, () => endpointMode
      ? resolveFossProviderPolicy(endpointMode, input.runtime_context.tenant_id, runtime.baseURL, this.egressPolicyResolver)
        .catch(async (error: unknown) => {
          // Not an attempt, so nothing below reports it. The person has to hear at once that the release ended.
          if (chain.localPrimary) await this.reportFailure(chain, { ...chain.localPrimary, error })
          throw error
        })
      : this.egressPolicyResolver.resolveForTenant(input.runtime_context.tenant_id, url))
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }

    if (runtime.authMode === 'none') {
      if (runtime.apiKey !== null || endpointMode !== 'local') {
        throw new ProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH', 'The local model did not resolve an approved keyless chat binding.')
      }
    } else if (!runtime.apiKey) {
      throw new ProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH', 'The selected provider credential is missing.')
    } else if (input.providerRequest.provider === 'anthropic') {
      headers['x-api-key'] = runtime.apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers.Authorization = `Bearer ${runtime.apiKey}`
    }
    // Serialization is a local preflight. Fail before creating a physical-attempt
    // identity or reservation if the bounded provider request cannot be encoded.
    const wire = input.providerRequest.chatWire
    const request = input.providerRequest.request
    let toolsJson = wire?.toolsJson
    if (wire && !toolsJson) toolsJson = await timeStepAwait(`${timing}.freeze_tools_ms`,
      () => wire.freezeTools(JSON.stringify(sortedToolKeys(request.tools ?? []))))
    const { requestBody, wireRequest, messagesJson, rawMessages, systemJson } = await timeStepAwait(`${timing}.serialize_request_ms`, async () => serializeCanonicalProviderRequest({
      providerRequest: input.providerRequest,
      model,
      ...(wire ? { wire: { ...wire, toolsJson: toolsJson! } } : {}),
    }))
    // Jev defaults to 32k tokens per question. Real coverage advisories exceeded it
    // (HTTP 400 max_tokens_exceeded). UTF-8 bytes conservatively bound text tokens;
    // retain the complete request and opt into the provider's documented 262k mode.
    // Small native judgments keep their existing latency/accuracy characteristics.
    if (input.providerRequest.protocol === 'typesafe_systemone' &&
        Buffer.byteLength(requestBody, 'utf8') > 32_000) {
      headers['TypeSafe-Danger-Zone-Long-Context'] = 'true'
    }
    await timeStepAwait(`${timing}.serialized_callback_ms`, async () => input.providerRequest.onSerializedRequest?.({
      requestBody,
      model,
      protocol: input.providerRequest.protocol,
    }))

    markStepTiming(`${timing}.provenance_started_offset_ms`)
    const canonicalSource = input.runtime_context.metadata?.canonical_loop_source
    if (typeof canonicalSource === 'string' && ['chat', 'task', 'research', 'chore'].includes(canonicalSource)) {
      const proof = serializedOwnerTextProvenance({
        expectation: input.runtime_context.metadata?.owner_text_expectation,
        request: wireRequest, rawMessages, systemJson,
        workload: String(input.runtime_context.metadata?.workload ?? input.runtime_context.runtime_key),
      })
      // The successful MAIN trace pairs this scalar with the provider's actual token count.
      // Exclude multimodal requests so visual tokens cannot bias a text calibration.
      const chatCapacityTextBytes = canonicalSource === 'chat' && input.runtime_context.runtime_key === 'canonical_agent.chat' &&
        messagesJson?.length && messagesJson.every(message => message.images.length === 0)
        ? messagesJson.reduce((total, message) => total + Buffer.byteLength(message.segments[0] ?? '') + 1,
          Buffer.byteLength(toolsJson ?? '') + Buffer.byteLength(systemJson ?? '')) : null
      input.providerRequest.sanitized_request_summary = {
        ...input.providerRequest.sanitized_request_summary, canonical_loop_source: canonicalSource,
        ...(proof ? { owner_text_provenance: proof } : {}),
        ...(chatCapacityTextBytes ? { chat_capacity_text_bytes: chatCapacityTextBytes } : {}),
      }
    }

    markStepTiming(`${timing}.provenance_finished_offset_ms`)

    // Freeze the prepared physical prefix durably before any egress/reservation. A failure
    // cannot turn an already successful provider response into a retryable caller failure.
    markStepTiming(`${timing}.serialized_offset_ms`)
    if (wire && messagesJson) await timeStepAwait(`${timing}.persist_prefix_ms`, () => wire.persistPrefix({ messagesJson, systemJson,
      model, protocol: input.providerRequest.protocol }))

    // Capacity is acquired after credential/egress preflight, but before the durable physical
    // attempt and budget reservation. Waiting for background headroom is not provider usage.
    const capturedRuntimeIdentity = this.runtimeIdentity()
    input.signal?.throwIfAborted()
    const capacity = await timeStepAwait(`${timing}.capacity_admission_ms`, () => this.capacityAdmission().acquire({
      runtimeEnvironment: capturedRuntimeIdentity.runtimeEnvironment ?? 'unmanaged',
      tenantId: input.runtime_context.tenant_id,
      provider: providerMemoryName(safeProviderIdentifier(runtime.provider_name || runtime.provider) ?? 'unknown', runtime),
      lane: input.runtime_context.lane === 'chat' && safeUuid(userId) ? 'foreground' : 'background',
      maxWaitMs: capacityTimeoutMs,
      leaseTtlMs: capacityTimeoutMs * 2,
      // The general total follows the number of chat workers, not a limit of this provider.
      ...(input.providerRequest.protocol === 'typesafe_systemone' ? { minimumTotal: NATIVE_JUDGMENT_CAPACITY } : {}),
    }))
    if (!capacity.admitted) {
      throw new ProviderCallError(
        'PROVIDER_CAPACITY_TIMEOUT',
        'Provider capacity remained occupied; no outbound attempt or budget reservation was started.'
      )
    }
    // Immediate Redis round-trips can take a few milliseconds. Only report actual contention.
    if (capacity.waitMs >= 500) {
      console.info('[provider-capacity] admitted after wait', {
        tenant_id: input.runtime_context.tenant_id,
        provider: safeProviderIdentifier(runtime.provider_name || runtime.provider) ?? 'unknown',
        lane:
          input.runtime_context.lane === 'chat' && safeUuid(userId) ? 'foreground' : 'background',
        wait_ms: capacity.waitMs,
        bypassed: capacity.bypassed,
      })
    }

    let cooldownProbe: symbol | null = null
    let released = false
    const releaseRoute = async () => {
      if (released) return
      released = true
      this.route429Cooldown.releaseProbe(cooldownKey, cooldownProbe)
      try {
        await capacity.release()
      } catch {
        // Redis leases expire after the bounded provider wall. Release transport failure must
        // never replace a provider result or the durable accounting error the caller needs.
        console.warn('[provider-capacity] lease release failed; waiting for expiry')
      }
    }
    try {
      input.signal?.throwIfAborted()
      // Recheck after credential, prefix and capacity waits, before creating a physical attempt.
      const remembered = await billingMemory?.inspect(input.runtime_context.tenant_id,
        input.providerRequest.provider, input.billingProbeToken ?? null)
      if (remembered) {
        const error = rememberedBillingError(input.runtime_context.tenant_id, input.providerRequest.provider, remembered)
        if (error) throw error
      }
      const attemptId = this.newAttemptId()
      markStepTiming(`${timing}.ledger_start_offset_ms`)
      const startedAt = this.now()
      const logicalRequestId =
        metadataIdentifier(metadata, 'logical_request_id', 'request_id') ||
        safeContextIdentifier(input.runtime_context.trace_id) ||
        safeContextIdentifier(input.runtime_context.run_id) ||
        attemptId
      const suppliedIdempotencyKey =
        metadataIdentifier(metadata, 'provider_attempt_idempotency_key') || attemptId
      // The automatic retry is a DIFFERENT physical attempt and must not collide with the one it is
      // retrying. Deriving the key rather than reusing it keeps the caller's duplicate protection
      // intact: a second `call()` with the same supplied key is still refused at sequence 0.
      const idempotencyKey =
        chain.sequence === 0
          ? suppliedIdempotencyKey
          : chain.kind === 'fallback'
            ? `${suppliedIdempotencyKey}.fallback.${chain.sequence}`
            : `${suppliedIdempotencyKey}.auto_retry.${chain.sequence}`
      const retryNumber =
        (metadataInteger(metadata, 'provider_retry_number', 'retry_number') ?? 0) + chain.sequence
      const parentAttemptId =
        chain.sequence === 0
          ? safeUuid(metadata.provider_parent_attempt_id)
          : safeUuid(chain.previousAttemptId)
      chain.previousAttemptId = attemptId
      const servicePrincipal = metadataIdentifier(metadata, 'service_principal')
      const origin = getProviderBudgetSource(input.runtime_context.tenant_id)
      const executionRun = safeContextIdentifier(input.runtime_context.run_id) || safeUuid(metadata.origin_run_id)
      const start = await timeStepAwait(`${timing}.ledger_start_ms`, () => this.ledger().start({
        attemptId,
        idempotencyKey,
        tenantId: input.runtime_context.tenant_id,
        actorKind: userId ? 'user' : servicePrincipal ? 'service' : 'system',
        actorUserId: safeUuid(userId),
        servicePrincipal,
        logicalRequestId,
        traceId: safeContextIdentifier(input.runtime_context.trace_id),
        // Chat utility calls retain their exact source run under origin_run_id. Preserve it
        // in the ledger as well; a random per-call trace alone cannot identify its budget pot.
        runId: executionRun || origin?.runId || undefined,
        runAttributionOnly: !executionRun && Boolean(origin?.runId),
        threadId: safeContextIdentifier(input.runtime_context.thread_id) || origin?.threadId || undefined,
        jobId: metadataIdentifier(metadata, 'job_id'),
        messageId: origin?.messageId
          ?? metadataIdentifier(metadata, 'message_id'),
        batchItemId: metadataIdentifier(metadata, 'batch_item_id'),
        toolRound: metadataInteger(metadata, 'tool_round', 'provider_tool_round'),
        retryNumber,
        parentAttemptId,
        workload:
          metadataIdentifier(metadata, 'workload') ||
          safeContextIdentifier(input.runtime_context.runtime_key) ||
          'unknown',
        runtimeKey: safeContextIdentifier(input.runtime_context.runtime_key) || 'unknown',
        lane: safeContextIdentifier(input.runtime_context.lane) || 'unknown',
        agentId: safeContextIdentifier(input.runtime_context.agent_id),
        hatId: safeContextIdentifier(input.runtime_context.hat_id),
        profileId: metadataIdentifier(metadata, 'profile_id'),
        bindingId: metadataIdentifier(metadata, 'binding_id'),
        provider: endpointMode === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : safeContextIdentifier(input.providerRequest.provider) || 'unknown',
        resolvedProvider: endpointMode === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : safeContextIdentifier(runtime.provider_name) || runtime.provider,
        requestedModel: safeContextIdentifier(selectionModel) || 'unknown',
        resolvedModel: safeContextIdentifier(model) || 'unknown',
        credentialId: safeUuid(runtime.credentialId),
        protocol: safeContextIdentifier(input.providerRequest.protocol) || 'unknown',
        endpointFingerprint: providerEndpointFingerprint(url),
        streamRequested: input.providerRequest.request.stream === true,
        requestMaxOutputTokens: requestMaxOutputTokens(input.providerRequest),
        startedAt,
        deadlineAt: completionTimeoutMs === null ? null : new Date(startedAt.getTime() + completionTimeoutMs),
      }))

      if (start.duplicate) {
        throw new ProviderCallError(
          'PROVIDER_ATTEMPT_DUPLICATE',
          'Duplicate provider-attempt idempotency key; outbound request was not sent.'
        )
      }

      const cooldown = this.route429Cooldown.admit(cooldownKey, this.now().getTime())
      cooldownProbe = cooldown.probe

      const isJevNormalizer = input.providerRequest.protocol === 'typesafe_systemone' &&
        metadataIdentifier(metadata, 'workload') === 'chat.tool_intent_normalizer'
      let jevNormalizerEstimate: ReturnType<typeof jevNormalizerInputTokenReservation> | null = null
      if (isJevNormalizer) {
        const requestBytes = Buffer.byteLength(requestBody, 'utf8')
        const criteriaCount = Object.values(responseRecord(request.questions) ?? {}).reduce<number>(
          (count, question) => count + Object.keys(responseRecord(responseRecord(question)?.criteria) ?? {}).length,
          0,
        )
        let nonAsciiBytes = 0
        let digitBytes = 0
        let whitespaceBytes = 0
        const digit = /\p{Decimal_Number}/u
        const whitespace = /\p{White_Space}/u
        for (const character of requestBody) {
          const nonAscii = character.charCodeAt(0) > 0x7f
          const bytes = nonAscii ? Buffer.byteLength(character, 'utf8') : 1
          if (nonAscii) nonAsciiBytes += bytes
          if (digit.test(character)) digitBytes += bytes
          if (whitespace.test(character)) whitespaceBytes += bytes
        }
        jevNormalizerEstimate = jevNormalizerInputTokenReservation(BigInt(requestBytes), BigInt(digitBytes))
        // Emit once per ledger attempt, including attempts skipped by the route cooldown.
        console.info('[ai-budget] jev normalizer request shape ' + JSON.stringify({
          attempt_id: start.attemptId,
          request_bytes: requestBytes,
          state_bytes: Buffer.byteLength(JSON.stringify(request.state) ?? '', 'utf8'),
          question_count: nativeQuestionCount,
          question_bytes: Buffer.byteLength(JSON.stringify(request.questions) ?? '', 'utf8'),
          criteria_count: criteriaCount,
          non_ascii_bytes: nonAsciiBytes,
          digit_bytes: digitBytes,
          whitespace_bytes: whitespaceBytes,
          estimate_quantity: jevNormalizerEstimate.quantity.toString(),
        }))
      }

      if (cooldown.bypass) {
        const endedAt = this.now()
        const until = new Date(cooldown.bypass.until).toISOString()
        // Distinguish a skipped route from a physical HTTP 429; no budget/egress.
        // Fail closed if this write fails rather than issue an unrecorded fallback.
        await this.ledger().finish({
          attemptId: start.attemptId, tenantId: input.runtime_context.tenant_id,
          terminalStatus: 'failed', endedAt, latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
          httpStatus: null, usageQuality: 'estimated', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          errorClass: 'ProviderRoute429Cooldown', errorCode: ROUTE_BYPASSED_429_COOLDOWN,
          providerErrorMessage: JSON.stringify({ reason: ROUTE_BYPASSED_429_COOLDOWN, until,
            probe_in_flight: cooldown.bypass.probeInFlight, transport_started: false }),
        })
        throw Object.assign(new ProviderCallError(ROUTE_BYPASSED_429_COOLDOWN,
          `Provider route is in 429 cooldown until ${until}${cooldown.bypass.probeInFlight ? '; recovery probe in flight' : ''}.`),
        { route429Cooldown: cooldown.bypass })
      }

      const maxOutputTokens = requestMaxOutputTokens(input.providerRequest)
      // Jev output is documented free: reserve its conservative input cost only.
      // This is NOT a wire output limit or a fabricated zero usage count.
      const estimate = jevNormalizerEstimate ??
        conservativeTextTokenReservation(requestBody, input.providerRequest.protocol === 'typesafe_systemone' ? 0 : maxOutputTokens)
      if (input.providerRequest.protocol === 'typesafe_systemone' && estimate.quantity !== null &&
          !isJevNormalizer) {
        // Each question can evaluate the shared state again; reserve the complete serialized
        // request per question, never a reduced state or an invented actual token count.
        estimate.quantity *= BigInt(nativeQuestionCount!)
      }
      const messages = input.providerRequest.request.messages
      const textOnlyInput = Array.isArray(messages) && messages.every(message => {
        const content = responseRecord(message)?.content
        return content === null || typeof content === 'string' ||
          (Array.isArray(content) && content.every(part =>
            ['text', 'input_text'].includes(String(responseRecord(part)?.type))))
      })
      let budgetDecision
      try {
        budgetDecision = await timeStepAwait(`${timing}.budget_reserve_ms`, () => this.budget().reserve({
          tenantId: input.runtime_context.tenant_id,
          attemptId: start.attemptId,
          idempotencyKey: `${start.attemptId}.budget.reserve`,
          estimate: {
            sku: 'usage_total',
            unit: 'token',
            quantity: estimate.quantity,
            complete: estimate.complete,
            ...(textOnlyInput && input.providerRequest.protocol !== 'typesafe_systemone' ? {
              inputQuantity: estimate.inputQuantity,
              outputQuantity: estimate.outputQuantity,
            } : {}),
          },
          reservedAt: startedAt,
        }))
      } catch (reservationError) {
        const endedAt = this.now()
        try {
          await this.ledger().finish({
            attemptId: start.attemptId,
            tenantId: input.runtime_context.tenant_id,
            terminalStatus: 'failed',
            endedAt,
            latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
            streamCompleted: input.providerRequest.request.stream === true ? false : null,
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

      const runtimeIdentity: ProviderEgressRuntimeIdentity = requiredProviderBudget
        ? capturedRuntimeIdentity
        : {}
      const requestWorkload =
        metadataIdentifier(metadata, 'workload') ??
        safeContextIdentifier(input.runtime_context.runtime_key)
      const interactiveChat =
        Boolean(userId?.trim()) &&
        input.runtime_context.lane === 'chat' &&
        metadataIdentifier(metadata, 'job_id') === null &&
        requestWorkload === 'canonical_agent.chat'
      const hasActiveEnforcedDailyBudget =
        requiredProviderBudget && hasEnforcedDailyProviderBudget(budgetDecision)
      const missingPriceCoverage =
        hasActiveEnforcedDailyBudget &&
        estimate.complete &&
        estimate.quantity !== null &&
        budgetDecision.reservations.some((row) =>
          isAICostBudgetKey(row.budgetKey) &&
          row.currency === 'USD' &&
          row.policyMode === 'enforce' &&
          (row.estimateQuality === 'unknown' || row.estimateQuality === 'partial')
        )
      // The latest per-model activation rule is narrower than the existing global unknown-cost
      // policy: an explicitly offered opaque chat model remains visible, but cannot use the
      // unknown-liability admission when its exact model price is missing.
      const activatedModelMissingPrice = isActivatedCatalogModelMissingPrice({
        selectionModel: runtime.selection_model,
        catalogPricingKnown: runtime.catalogPricingKnown,
        missingPriceCoverage,
      })
      // Incomplete price coverage is a warning for every workload under an active enforced daily
      // budget: the reservation stays recorded as unknown liability and only known spend at the cap
      // (or a complete enforce decision that would block) withholds the provider call.
      const unknownCoverageException =
        hasActiveEnforcedDailyBudget &&
        (budgetDecision.quality === 'partial' || budgetDecision.quality === 'unknown')
      const interactiveCoverageException =
        interactiveChat && unknownCoverageException && !activatedModelMissingPrice
      const knownSpendOverCap =
        !activatedModelMissingPrice &&
        (interactiveChat || unknownCoverageException) &&
        hasExceededEnforcedDailyProviderBudgetByKnownSpend(budgetDecision)
      const enforcementDenied =
        !activatedModelMissingPrice &&
        isAIBudgetEnforcementDenied(budgetDecision) && !interactiveCoverageException
      const incompleteCoverage = requiredProviderBudget && budgetDecision.quality !== 'complete'
      if (incompleteCoverage) {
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
                  : interactiveChat
                    ? 'interactive_chat_exception_not_applicable'
                    : 'background_exception_not_applicable',
          tenant_id: input.runtime_context.tenant_id,
          runtime_key: input.runtime_context.runtime_key,
          trace_id: input.runtime_context.trace_id,
          attempt_id: start.attemptId,
          runtime_environment:
            safeProviderIdentifier(runtimeIdentity.runtimeEnvironment) ?? 'unknown',
          runtime_process_name: safeProviderIdentifier(runtimeIdentity.processName) ?? 'unknown',
          provider: safeProviderIdentifier(input.providerRequest.provider) ?? 'unknown',
          model: safeProviderIdentifier(input.providerRequest.request.model) ?? 'unknown',
          protocol: safeProviderIdentifier(input.providerRequest.protocol) ?? 'unknown',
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
        await this.ledger().finish({
          attemptId: start.attemptId,
          tenantId: input.runtime_context.tenant_id,
          terminalStatus: 'failed',
          endedAt,
          latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
          streamCompleted: input.providerRequest.request.stream === true ? false : null,
          usageQuality: 'unknown',
          errorClass: 'AIBudgetExceededError',
          errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
        })
        await this.budget().releaseNotDelivered({
          tenantId: input.runtime_context.tenant_id,
          attemptId: start.attemptId,
          proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'),
          observedAt: endedAt,
        })
        const costBudget = budgetDecision.reservations.find(row => isAICostBudgetKey(row.budgetKey))?.budgetKey
        throw new AIBudgetExceededError({ budgetKey: costBudget && isAICostBudgetKey(costBudget) ? costBudget : undefined })
      }

      const pricedAdmission = requiredProviderBudget
        ? issueProviderBudgetEgressAdmission({
            decision: budgetDecision,
            tenantId: input.runtime_context.tenant_id,
            attemptId: start.attemptId,
            runtimeIdentity,
          })
        : undefined
      const providerBudgetAdmission =
        pricedAdmission ??
        (requiredProviderBudget && unknownCoverageException && !knownSpendOverCap &&
          !activatedModelMissingPrice
          ? issueUnknownCoverageEgressAdmission({
              decision: budgetDecision,
              tenantId: input.runtime_context.tenant_id,
              attemptId: start.attemptId,
              runtimeIdentity,
            })
          : undefined)
      if (requiredProviderBudget && !providerBudgetAdmission) {
        const endedAt = this.now()
        await this.ledger().finish({
          attemptId: start.attemptId,
          tenantId: input.runtime_context.tenant_id,
          terminalStatus: 'failed',
          endedAt,
          latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
          streamCompleted: input.providerRequest.request.stream === true ? false : null,
          usageQuality: 'unknown',
          errorClass: 'ProviderBudgetCoverageError',
          // Persist the no-transport proof code; the caller receives the coverage error below.
          errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
        })
        await this.budget().releaseNotDelivered({
          tenantId: input.runtime_context.tenant_id,
          attemptId: start.attemptId,
          proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'),
          observedAt: endedAt,
        })
        const coverageError = new ProviderCallError(
          'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
          'Provider egress requires a complete known-price reservation under an active tenant daily USD enforcement policy.'
        )
        const reservationMissingPrice =
          hasActiveEnforcedDailyBudget &&
          estimate.quantity !== null &&
          budgetDecision.reservations.some((row) =>
            isAICostBudgetKey(row.budgetKey) &&
            row.currency === 'USD' &&
            row.policyMode === 'enforce' &&
            row.estimateQuality === 'unknown' &&
            row.estimateAmountMicros === null
          )
        if (activatedModelMissingPrice || reservationMissingPrice) {
          coverageError.budgetCoverageReason = 'price_unavailable'
          // Run termination has no provider argument. Retain the attributed reason for replay.
          Object.assign(coverageError, {
            provider_failure: classifyProviderFailure(coverageError, runtime.provider_name),
          })
        }
        throw coverageError
      }

      const streaming = input.providerRequest.request.stream === true && Boolean(input.onStreamDelta) &&
        PROVIDER_RESPONSE_STREAMING_PROTOCOLS.has(input.providerRequest.protocol)
      let response: Response
      const cancelBeforeTransport = async (): Promise<never> => {
        const endedAt = this.now()
        const cancelled = ProviderRequestNotSentError.cancelledBeforeTransport(
          'Provider request was cancelled before transport started.'
        )
        await this.finishWithUnknownFallback({
          outcome: {
            attemptId: start.attemptId,
            tenantId: input.runtime_context.tenant_id,
            terminalStatus: 'cancelled',
            endedAt,
            latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
            streamCompleted: input.providerRequest.request.stream === true ? false : null,
            usageQuality: 'unknown',
            errorClass: cancelled.name,
            errorCode: cancelled.code,
          },
          observedAt: endedAt,
        })
        await this.budget().releaseNotDelivered({
          tenantId: input.runtime_context.tenant_id,
          attemptId: start.attemptId,
          proof: cancelled.budgetProof,
          observedAt: endedAt,
        })
        throw cancelled
      }
      if (input.beforeSend) {
        try {
          await input.beforeSend()
        } catch (refusal) {
          // Nothing left this process. Close the attempt and return the reservation, then report why.
          await cancelBeforeTransport().catch(closed => {
            if (!(closed instanceof ProviderRequestNotSentError)) throw new AggregateError([refusal, closed],
              'Provider refusal and its settlement failed')
          })
          throw refusal
        }
      }
      if (input.signal?.aborted) return await cancelBeforeTransport()
      // Only a refusal before the first physical send proves non-delivery.
      // A refused redirect cannot release liability for a preceding request.
      let admitted = false
      let refused = false
      const beforeTransport = input.beforeTransport && (() => {
        try {
          input.beforeTransport!()
          admitted = true
        } catch (error) {
          refused = true
          throw error
        }
      })
      try {
        if (input.runtime_context.metadata?.utility === 'chat_predecider')
          recordStepTiming('turn.lean.decision.jev_gateway_ready_unix_ms', Date.now())
        response = await timeStepAwait(`${timing}.http_dispatch_ms`, () => this.fetchProvider(
          url,
          {
            method: 'POST',
            signal: input.signal,
            headers,
            body: requestBody,
          },
          {
            tenantId: input.runtime_context.tenant_id,
            ...(beforeTransport ? { beforeTransport } : {}),
            ...(input.onTransportStarted ? { onTransportStarted: input.onTransportStarted } : {}),
            policy: egressPolicy ?? undefined,
            ...(input.runtime_context.runtime_key === 'canonical_agent.chat' && input.runtime_context.lane === 'chat'
              ? { maxBytes: runtime.mainModelResponseMaxBytes ?? DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES } : {}),
            timeoutMs: streaming && silenceMs !== null ? null : completionTimeoutMs,
            ...(streaming ? { streamResponse: true, silenceMs } : {}),
            ...(providerBudgetAdmission
              ? { attemptId: start.attemptId, providerBudgetAdmission }
              : {}),
          }
        ))
      } catch (error) {
        // The protected fetch also observes cancellation during DNS. An injected
        // transport that skips the guard cannot supply this non-delivery proof.
        const cancelledDuringAdmission = beforeTransport && this.fetchProvider === providerFetch && input.signal?.aborted
        if (!admitted && (refused || cancelledDuringAdmission)) return await cancelBeforeTransport()
        this.route429Cooldown.observe(cooldownKey, null, null, false, this.now().getTime())
        const endedAt = this.now()
        const classified = classifyAttemptError(error)
        // Nothing was sent: a plain failure with a known reason, and nothing to pay.
        const notSent = neverConnected(error)
        await this.finishWithUnknownFallback({
          outcome: {
            attemptId: start.attemptId,
            tenantId: input.runtime_context.tenant_id,
            terminalStatus: notSent ? 'failed' : classified.terminalStatus,
            endedAt,
            latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
            streamCompleted: input.providerRequest.request.stream === true ? false : null,
            usageQuality: 'unknown',
            errorClass: notSent ? 'ProviderUnreachableError' : classified.errorClass,
            errorCode: notSent ? 'PROVIDER_TRANSPORT_NOT_STARTED' : classified.errorCode,
          },
          observedAt: endedAt,
        })
        const released = notSent && await this.budget().releaseNotDelivered({
          tenantId: input.runtime_context.tenant_id, attemptId: start.attemptId,
          proof: createAIBudgetProviderNotDeliveredProof('transport_not_started'), observedAt: endedAt,
        }).then(() => true, () => false) // Refused by the database: the cost stays reserved, as for any other failure.
        if (!released) try {
          await this.budget().retainUnknownLiability({
            tenantId: input.runtime_context.tenant_id,
            attemptId: start.attemptId,
            reasonCode: 'provider_delivery_unknown',
            observedAt: endedAt,
          })
        } catch (budgetError) {
          throw new AggregateError(
            [error, budgetError],
            'Provider call failed and budget lifecycle persistence failed'
          )
        }
        const providerFailure = Object.assign(new ProviderCallError(
          classified.errorCode,
          `Provider request did not produce an observable response (${classified.errorCode}).`
        ), { cause: error })
        if (classified.terminalStatus !== 'cancelled') await this.reportFailure(chain, {
          tenantId: input.runtime_context.tenant_id, actorUserId: safeUuid(userId),
          provider: runtime.provider_name || runtime.provider, model,
          credentialId: safeUuid(runtime.credentialId),
          workload: metadataIdentifier(metadata, 'workload') || input.runtime_context.runtime_key || 'unknown',
          ...(endpointMode ? { localModel: { mode: endpointMode } } : {}),
          error: providerFailure,
        })
        throw providerFailure
      }

      if (response.status !== 429) this.route429Cooldown.observe(cooldownKey, response.status, null, false, this.now().getTime())
      let payload: unknown = null
      let responseParseFailed = false
      let streamReadError: unknown
      let firstChunkMs: number | undefined
      if (streaming && response.ok) {
        const result = await timeStepAwait(`${timing}.response_body_ms`,
          () => readOpenAIEventStream(response, input.onStreamDelta!, start.attemptId,
            () => Math.max(0, this.now().getTime() - startedAt.getTime())))
        payload = result.payload
        responseParseFailed = !result.completed
        streamReadError = result.error
        firstChunkMs = result.firstChunkMs
      } else {
        try {
          const responseText = await timeStepAwait(`${timing}.response_body_ms`, () => response.text())
          try { payload = JSON.parse(responseText) } catch {
            payload = responseText
            responseParseFailed = true
          }
        } catch (error) {
          streamReadError = input.signal?.aborted ? input.signal.reason : undefined
          responseParseFailed = true
        }
      }

      const endedAt = this.now()
      const usage = parseProviderUsage(payload)
      markStepTiming(input.onResponseReady && input.runtime_context.runtime_key === 'canonical_agent.chat' ? 'writer.delivery.provider_response_parsed_offset_ms'
        : `${timing}.response_parsed_offset_ms`)
      const requestId = providerRequestId(response, payload)
      const reportedModel = safeProviderIdentifier(responseRecord(payload)?.model, 200)
      const providerError = providerErrorIdentity(payload)
      const commonOutcome = {
        attemptId: start.attemptId,
        tenantId: input.runtime_context.tenant_id,
        endedAt,
        latencyMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
        firstChunkMs,
        streamCompleted:
          input.providerRequest.request.stream === true ? !responseParseFailed && (!streaming || response.ok) : null,
        httpStatus: response.status,
        providerRequestId: requestId,
        reportedModel,
        usage: usage.normalized,
        usageQuality: usage.quality,
        rawProviderUsage: usage.raw,
        usageParserVersion: usage.parserVersion,
        providerErrorType: providerError.type,
        providerErrorCode: providerError.code,
      } as const

      if (!response.ok) {
        const nativeDetail = input.providerRequest.protocol === 'typesafe_systemone' && payload &&
          typeof payload === 'object' && 'detail' in payload ? payload.detail : null
        const nativeErrorType = nativeDetail && typeof nativeDetail === 'object' && 'error_type' in nativeDetail &&
          typeof nativeDetail.error_type === 'string' ? nativeDetail.error_type : null
        const explanation = providerErrorMessage(payload) ?? nativeErrorType
        const safeProviderMessage = redactProviderErrorMessage(
          input.providerRequest.protocol === 'typesafe_systemone'
            ? `HTTP ${response.status}${explanation ? `: ${explanation}` : ''}` : explanation, runtime.apiKey ? [runtime.apiKey] : [])
        const parameterDiagnostic = response.status === 400 ? providerParameterDiagnostic(payload) : null
        if (parameterDiagnostic) {
          console.warn('[ai-provider-request-rejected]', {
            attempt_id: start.attemptId, http_status: response.status,
            parameter: parameterDiagnostic.parameter, reason: parameterDiagnostic.reason,
          })
        }
        const safeParameter = parameterDiagnostic
          ? `; provider_parameter=${parameterDiagnostic.parameter ?? 'unknown'}; provider_parameter_reason=${parameterDiagnostic.reason}`
          : ''
        const safeCode = providerError.code ? `; provider_code=${providerError.code}` : ''
        // Keep the existing fixed-vocabulary shape diagnostics beside the redacted explanation.
        const shapeViolations =
          response.status >= 400 && response.status < 500
            ? describeProviderRequestShape(input.providerRequest.request)
            : []
        const safeShape = shapeViolations.length
          ? `; request_shape=${shapeViolations.join(',')}`
          : ''
        const providerFailure = Object.assign(new ProviderCallError(
          'PROVIDER_HTTP_ERROR',
          `Provider request failed with HTTP ${response.status}${safeCode}${safeShape}${safeParameter}.${safeProviderMessage ? ` ${safeProviderMessage}` : ''}`,
          response.status
        ), { providerResponseRejected: true, chatCapacityRecovery: Boolean(input.providerRequest.chatWire &&
          input.runtime_context.runtime_key === 'canonical_agent.chat'), providerDetail: {
          errorStatus: providerError.code ?? providerError.type ??
            safeProviderIdentifier(responseRecord(responseRecord(payload)?.error)?.status, 100),
          message: safeProviderMessage,
          retryAfterMs: Number(response.headers.get('retry-after')) > 0
            ? Number(response.headers.get('retry-after')) * 1000 : null,
        } })
        const retryAfter = response.headers.get('retry-after')?.trim()
        if (retryAfter) {
          const seconds = /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : null
          const date = seconds === null ? Date.parse(retryAfter) : NaN
          const wait = seconds === null ? date - this.now().getTime() : seconds * 1000
          if (Number.isFinite(wait)) providerFailure.rateLimitRetryAfterMs = Math.max(0, wait)
        }
        // Remember the actual provider response before ledger/notification persistence: another
        // worker must not spend on this provider while this terminal outcome is being stored.
        if (response.status === 429) this.route429Cooldown.observe(cooldownKey, 429,
          response.headers.get('retry-after'), isFailoverEligibleProviderError(providerFailure, input.providerRequest.provider),
          this.now().getTime())
        const rejection = billingRejection(input.providerRequest.provider, response.status, providerFailure.providerDetail)
        if (rejection) {
          if (input.runtime_context.tenant_id === SARA_OWNER_TENANT_ID && input.providerRequest.provider === 'tokenplan') {
            rejection.tokenPlanAttemptId = start.attemptId
          }
          await billingMemory?.reject(input.runtime_context.tenant_id, input.providerRequest.provider, rejection)
        }
        const capacityRejectedWithoutUsage =
          response.status === 400 &&
          usage.quality === 'unknown' &&
          usage.raw === null &&
          Object.keys(usage.normalized).length === 0 &&
          (isProviderContextCapacityRejection(providerFailure) ||
            (input.providerRequest.protocol === 'typesafe_systemone' && nativeErrorType === 'max_tokens_exceeded'))
        // A client rejection has not generated a completion. A request timeout
        // (408) does not prove that; any reported usage also keeps normal settlement.
        const requestRejectedWithoutUsage =
          response.status >= 400 && response.status < 500 && response.status !== 408 &&
          usage.quality === 'unknown' && usage.raw === null &&
          Object.keys(usage.normalized).length === 0
        await this.finishWithUnknownFallback({
          outcome: {
            ...commonOutcome,
            terminalStatus: 'failed',
            errorClass: 'ProviderHttpError',
            providerErrorMessage: safeProviderMessage,
            errorCode: capacityRejectedWithoutUsage
              ? 'PROVIDER_CAPACITY_REJECTED_NO_USAGE'
              : 'PROVIDER_HTTP_ERROR',
          },
          observedAt: endedAt,
        })
        if (capacityRejectedWithoutUsage || requestRejectedWithoutUsage) {
          await this.budget().releaseNotDelivered({
            tenantId: input.runtime_context.tenant_id,
            attemptId: start.attemptId,
            proof: createAIBudgetProviderNotDeliveredProof(capacityRejectedWithoutUsage
              ? 'provider_capacity_rejection_no_usage' : 'provider_error_no_usage'),
            observedAt: endedAt,
          })
        } else {
          await this.settleWithUnknownFallback({
            tenantId: input.runtime_context.tenant_id,
            attemptId: start.attemptId,
            usage: usage.normalized,
            usageQuality: usage.quality,
            observedAt: endedAt,
          })
        }
        await this.reportFailure(chain, {
          tenantId: input.runtime_context.tenant_id, actorUserId: safeUuid(userId),
          provider: runtime.provider_name || runtime.provider, model,
          credentialId: safeUuid(runtime.credentialId),
          workload: metadataIdentifier(metadata, 'workload') || input.runtime_context.runtime_key || 'unknown',
          ...(endpointMode ? { localModel: { mode: endpointMode } } : {}),
          error: providerFailure,
        })
        throw providerFailure
      }

      // A 200 with no completion choice and no usage is a provider failure, not the model's
      // JSON failing a caller's schema. Classify it before delivery so the existing bounded
      // retry/fallback policy can run, retaining unknown liability for the empty attempt.
      const choices = responseRecord(payload)?.choices
      const emptyCompletion = !streaming && !responseParseFailed &&
        PROVIDER_RESPONSE_STREAMING_PROTOCOLS.has(input.providerRequest.protocol) &&
        (choices === undefined || (Array.isArray(choices) && choices.length === 0)) && usage.raw === null
      if (responseParseFailed || emptyCompletion) {
        const classified = streamReadError ? classifyAttemptError(streamReadError) : null
        const errorCode = emptyCompletion ? 'PROVIDER_EMPTY_COMPLETION' : classified?.errorCode ?? 'PROVIDER_RESPONSE_INVALID'
        const streamErrorStatus = streaming ? providerError.code ?? providerError.type : null
        const safeProviderMessage = streamErrorStatus
          ? redactProviderErrorMessage(providerErrorMessage(payload), runtime.apiKey ? [runtime.apiKey] : [])
          : null
        await this.finishWithUnknownFallback({
          outcome: {
            ...commonOutcome,
            terminalStatus: emptyCompletion ? 'failed' : classified?.terminalStatus ?? 'unknown',
            errorClass: emptyCompletion ? 'ProviderEmptyCompletionError' : classified?.errorClass ?? 'ProviderResponseParseError',
            ...(streamErrorStatus ? { providerErrorMessage: safeProviderMessage } : {}),
            errorCode,
          },
          observedAt: endedAt,
        })
        await this.settleWithUnknownFallback({
          tenantId: input.runtime_context.tenant_id,
          attemptId: start.attemptId,
          usage: usage.normalized,
          usageQuality: usage.quality,
          observedAt: endedAt,
        })
        if (streamReadError instanceof ProviderStreamInterruptedError) {
          await this.reportFailure(chain, {
            tenantId: input.runtime_context.tenant_id, actorUserId: safeUuid(userId),
            provider: runtime.provider_name || runtime.provider, model,
            credentialId: safeUuid(runtime.credentialId),
            workload: metadataIdentifier(metadata, 'workload') || input.runtime_context.runtime_key || 'unknown',
            ...(endpointMode ? { localModel: { mode: endpointMode } } : {}),
            error: streamReadError,
          })
          throw streamReadError
        }
        if (streamReadError instanceof ProviderVisiblePartialError) throw streamReadError
        const failure = Object.assign(new ProviderCallError(
          errorCode,
          emptyCompletion ? 'Provider returned no completion choice or usage.'
            : streaming ? 'Provider event stream did not complete.' : 'Provider response was not valid JSON.'
        ), streamReadError ? { cause: streamReadError } : {})
        if (streamErrorStatus) {
          failure.providerDetail = { errorStatus: streamErrorStatus, message: safeProviderMessage, retryAfterMs: null }
        }
        if (emptyCompletion) await this.reportFailure(chain, {
          tenantId: input.runtime_context.tenant_id, actorUserId: safeUuid(userId),
          provider: runtime.provider_name || runtime.provider, model,
          credentialId: safeUuid(runtime.credentialId),
          workload: metadataIdentifier(metadata, 'workload') || input.runtime_context.runtime_key || 'unknown',
          ...(endpointMode ? { localModel: { mode: endpointMode } } : {}),
          error: failure,
        })
        throw failure
      }

      await billingMemory?.complete(input.runtime_context.tenant_id, input.providerRequest.provider, null)
      await timeStepAwait(input.onResponseReady && input.runtime_context.runtime_key === 'canonical_agent.chat' ? 'writer.delivery.provider_outcome_ms'
        : `${timing}.outcome_persist_ms`, () => this.finishWithUnknownFallback({
        outcome: {
          ...commonOutcome,
          terminalStatus: 'succeeded',
        },
        observedAt: endedAt,
      }))
      // The physical outcome is authoritative for the canonical final run counters. Persist it
      // before delivery; budget settlement and all noncritical bookkeeping follow visibility.
      // A delivery failure cannot change this real success or lose its provider usage.
      let deliveryFailure: ProviderResponseDeliveryError | undefined
      try { await input.onResponseReady?.(payload) }
      catch (error) { deliveryFailure = new ProviderResponseDeliveryError(error) }

      const settlement = {
        tenantId: input.runtime_context.tenant_id,
        attemptId: start.attemptId,
        usage: usage.normalized,
        usageQuality: usage.quality,
        observedAt: endedAt,
      }
      // Defer only the exact evidence shape already replayed by recoverTerminalReservations.
      // Without a reservation or provider-reported input/output, that durable replay is not
      // established: retain synchronous settlement and its error contract for those cases.
      const recoverable = budgetDecision.configured &&
        budgetDecision.reservations.length > 0 && usage.quality === 'provider_reported' &&
        Number.isSafeInteger(usage.normalized.inputTokens) && usage.normalized.inputTokens! >= 0 &&
        Number.isSafeInteger(usage.normalized.outputTokens) && usage.normalized.outputTokens! >= 0
      if (recoverable && input.runtime_context.runtime_key === 'canonical_agent.chat' &&
          input.runtime_context.lane === 'chat') {
        let started = false
        const startOnce = () => {
          if (started) return
          started = true
          this.startRecoverableSettlement(settlement)
        }
        let accepted = false
        try { accepted = input.onRecoverableSettlementReady?.(startOnce) === true }
        catch (error: unknown) {
          // The durable outcome/reservation still owns recovery. A failed handoff must not
          // retry successful provider output or lose the existing immediate fallback.
          console.error('[ai-budget] Settlement handoff failed; starting recoverable settlement', {
            event: 'ai_budget.deferred_settlement_handoff_failed',
            tenant_id: settlement.tenantId,
            attempt_id: settlement.attemptId,
            error_class: error instanceof Error ? error.name : 'UnknownError',
          })
        }
        if (!accepted) startOnce()
      } else {
        if (recoverable && input.beforeSettlement && !deliveryFailure) {
          // The provider is done with this request. A waiting settlement must not occupy its place.
          await releaseRoute()
          await input.beforeSettlement().catch(() => undefined)
        }
        await this.settleWithUnknownFallback(settlement)
      }
      if (deliveryFailure) throw deliveryFailure
      return payload
    } finally {
      await releaseRoute()
    }
  }
}
