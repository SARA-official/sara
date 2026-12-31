import { randomUUID } from 'crypto'
import { providerErrorMessage, redactProviderErrorMessage } from '../ai-runtime/usage/providerErrorMessage'
import { getDatabase } from '../config/database'
import { conservativeTextTokenReservation } from '../ai-runtime/usage/budget'
import {
  AccountedProviderCallError,
  AccountedProviderHttpResponseError,
  ProviderAttemptAccounting,
  type AccountedProviderExecution,
  type AccountedProviderExecutionLifecycle,
  type ProviderAttemptDispatcherAccounting,
} from '../ai-runtime/usage/ProviderAttemptAccounting'
import { parseProviderUsage } from '../ai-runtime/usage/providerAttempt'
import { SourceRecheckError } from '../ai-runtime/usage/budget/errors'
import { emitProviderFailure } from '../ai-runtime/usage/providerKeyIssue'
import { parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import {
  beginProviderPayloadCapture,
  captureProviderResponseCopy,
  providerPayloadErrorIdentity,
  type ProviderPayloadCaptureHandle,
} from '../ai-runtime/gateway/providerPayloadCapture'
import type { ProviderEndpointPolicy } from './providerEgress'
import { providerFetch, type ProviderFetchOptions } from './providerEgress'
import { providerEgressPolicyService } from './ProviderEgressPolicyService'
import { FOSS_CUSTOM_MODEL_CATALOG, resolveFossProviderPolicy, type FossProviderEndpointMode } from './FossLocalProviderPolicy'

export type ProtectedProviderFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>

interface ProviderTransportAccountingContext {
  actorUserId?: string | null
  servicePrincipal?: string
  workload?: string
  runtimeKey?: string
  lane?: string
  provider?: string
  model?: string
  credentialId?: string | null
  protocol?: string
  logicalRequestId?: string | null
  jobId?: string | null
  batchItemId?: string | null
  /** Exact server-owned triggering chat message; never sent to the provider. */
  messageId?: string | null
  reservationEstimate?: {
    sku: string
    unit: string
    quantity: bigint | null
    complete: boolean
  }
}

interface ProviderTransportAccountingBoundary {
  createDispatcherAccounting?(): ProviderAttemptDispatcherAccounting
  execute<T>(input: AccountedProviderExecution<T>): Promise<T>
}

interface TenantProviderTransportOptions {
  tenantId?: string | null
  timeoutMs?: number
  maxBytes?: number
  streamResponse?: boolean
  policyResolver?: {
    resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null>
  }
  fetchProvider?: (
    url: string,
    init: RequestInit,
    options?: ProviderFetchOptions
  ) => Promise<Response>
  accounting?: ProviderTransportAccountingContext
  accountingBoundary?: ProviderTransportAccountingBoundary
  /** Server-only winning physical attempt, after successful canonical dispatch/settlement. */
  onProviderAttemptSettled?: (attemptId: string) => void
  /** Runs before a retry or a fallback model gets the text; throws when the source may no longer be read. */
  recheckSource?: () => Promise<void>
}

function bodyText(body: RequestInit['body']): string | null {
  return typeof body === 'string' ? body : null
}

function bodyRecord(serialized: string | null): Record<string, unknown> | null {
  if (!serialized) return null
  try {
    const parsed = JSON.parse(serialized)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function inferredProvider(url: URL): string {
  const hostname = url.hostname.toLowerCase()
  if (hostname.includes('deepseek')) return 'deepseek'
  if (hostname.includes('anthropic')) return 'anthropic'
  if (hostname.includes('openrouter')) return 'openrouter'
  if (hostname.includes('z.ai')) return 'zai'
  if (hostname.includes('openai')) return 'openai'
  return hostname.replace(/[^a-z0-9._-]/g, '_').slice(0, 100) || 'unknown'
}

function inferredProtocol(url: URL, provider: string): string {
  if (url.pathname.endsWith('/messages')) return 'anthropic_messages'
  if (url.pathname.endsWith('/responses')) return 'openai_responses'
  if (url.pathname.endsWith('/chat/completions')) return provider === 'qwen' || provider === 'tokenplan'
    ? 'openai_chat_completions' : `${provider}_chat_completions`
  if (url.pathname.endsWith('/embeddings')) return 'openai_embeddings'
  if (url.pathname.includes('/batches') || url.pathname.includes('/files')) {
    return 'openai_batch_control'
  }
  return 'provider_http'
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const AUDIO_WORKLOAD_PATTERN = /voice|speech|transcri|dictat|tts|stt/i
const AUDIO_BODY_MARKERS = ['"input_audio"', '"audio_url"', '"inline_data"', '"inlineData"']

/**
 * The diagnostic payload capture takes text-generation JSON calls only. Embeddings, batch and
 * file control calls are not model prompts, and anything that looks like voice or carries an
 * audio part is excluded outright: an audio body is large, binary in spirit and not a prompt.
 */
function payloadCaptureEligible(input: {
  textGeneration: boolean
  serializedBody: string | null
  labels: Array<string | undefined>
}): input is { textGeneration: true; serializedBody: string; labels: Array<string | undefined> } {
  if (!input.textGeneration || typeof input.serializedBody !== 'string') return false
  if (input.labels.some((label) => label && AUDIO_WORKLOAD_PATTERN.test(label))) return false
  const body = input.serializedBody
  return !AUDIO_BODY_MARKERS.some((marker) => body.includes(marker))
}

class ProviderStreamUsageCollector {
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private readonly usage: Record<string, number> = {}
  private reportedModel: string | null = null
  private terminalObserved = false
  private finishReason: string | null = null
  private stopReason: string | null = null

  push(chunk: Uint8Array): boolean {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    this.drainLines()
    if (this.buffer.length > 64 * 1024) this.buffer = ''
    return this.terminalObserved
  }

  finish(): { usagePayload?: unknown; reportedModel: string | null } {
    this.buffer += this.decoder.decode()
    this.drainLines(true)
    const hasUsage = Object.keys(this.usage).length > 0
    return {
      ...(hasUsage || this.finishReason || this.stopReason
        ? {
            usagePayload: {
              ...(hasUsage ? { usage: this.usage } : {}),
              ...(this.finishReason ? { finish_reason: this.finishReason } : {}),
              ...(this.stopReason ? { stop_reason: this.stopReason } : {}),
            },
          }
        : {}),
      reportedModel: this.reportedModel,
    }
  }

  private drainLines(includeRemainder = false): void {
    const lines = this.buffer.split(/\r?\n/u)
    const remainder = lines.pop() ?? ''
    this.buffer = includeRemainder ? '' : remainder
    for (const line of lines) this.consumeLine(line)
    if (includeRemainder && remainder.trim()) this.consumeLine(remainder)
  }

  private consumeLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const data = trimmed.slice(5).trim()
    if (!data) return
    if (data === '[DONE]') {
      this.terminalObserved = true
      return
    }
    let payload: Record<string, unknown> | null = null
    try {
      payload = record(JSON.parse(data))
    } catch {
      return
    }
    if (!payload) return
    if (payload.type === 'message_stop' || payload.type === 'response.completed') {
      this.terminalObserved = true
    }
    const message = record(payload.message)
    const response = record(payload.response)
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    const firstChoice = record(choices[0])
    const delta = record(payload.delta)
    if (typeof firstChoice?.finish_reason === 'string') {
      this.finishReason = firstChoice.finish_reason
    }
    const stopReason = payload.stop_reason ?? delta?.stop_reason ?? message?.stop_reason
    if (typeof stopReason === 'string') this.stopReason = stopReason
    const usage = record(payload.usage) ?? record(message?.usage) ?? record(response?.usage)
    const model = payload.model ?? message?.model ?? response?.model
    if (typeof model === 'string' && model.trim()) this.reportedModel = model.trim()
    if (!usage) return
    const normalized = parseProviderUsage({ usage }).normalized
    if (normalized.inputTokens !== undefined) this.usage.input_tokens = normalized.inputTokens
    if (normalized.outputTokens !== undefined) this.usage.output_tokens = normalized.outputTokens
    if (normalized.totalTokens !== undefined) this.usage.total_tokens = normalized.totalTokens
    if (normalized.cachedInputTokens !== undefined) {
      this.usage.cache_read_input_tokens = normalized.cachedInputTokens
    }
    if (normalized.cacheWriteInputTokens !== undefined) {
      this.usage.cache_creation_input_tokens = normalized.cacheWriteInputTokens
    }
    if (normalized.reasoningTokens !== undefined) {
      this.usage.reasoning_tokens = normalized.reasoningTokens
    }
    if (normalized.audioInputTokens !== undefined) {
      this.usage.input_audio_tokens = normalized.audioInputTokens
    }
    if (normalized.audioOutputTokens !== undefined) {
      this.usage.output_audio_tokens = normalized.audioOutputTokens
    }
  }
}

function streamingResponse(
  response: Response,
  lifecycle: AccountedProviderExecutionLifecycle
): Response {
  if (!response.body) return response
  const reader = response.body.getReader()
  const collector = new ProviderStreamUsageCollector()
  let terminal = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (!next.done) {
          const protocolComplete = collector.push(next.value)
          controller.enqueue(next.value)
          if (protocolComplete && !terminal) {
            terminal = true
            const observed = collector.finish()
            await lifecycle.completeStream({
              response,
              usagePayload: observed.usagePayload,
              reportedModel: observed.reportedModel,
            })
            await reader.cancel('provider stream terminal marker consumed')
            controller.close()
          }
          return
        }
        if (terminal) return
        terminal = true
        const observed = collector.finish()
        await lifecycle.completeStream({
          response,
          usagePayload: observed.usagePayload,
          reportedModel: observed.reportedModel,
        })
        controller.close()
      } catch (error) {
        if (!terminal) {
          terminal = true
          try {
            await lifecycle.failStream(error)
          } catch (accountingError) {
            controller.error(accountingError)
            return
          }
        }
        controller.error(error)
      }
    },
    async cancel(reason) {
      if (terminal) return
      terminal = true
      try {
        await reader.cancel(reason)
      } catch (error) {
        await lifecycle.failStream(error)
        throw error
      }
      await lifecycle.cancelStream(reason)
    },
  })
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * Adapts the common pinned provider transport to SDK fetch hooks. Endpoint
 * policy is resolved inside the hook because one SDK client may call several
 * provider paths. Tenant input never supplies the policy object itself.
 */
export function createProtectedProviderFetch(
  options: TenantProviderTransportOptions
): ProtectedProviderFetch {
  const tenantId = options.tenantId?.trim() || undefined
  const policyResolver = options.policyResolver ?? providerEgressPolicyService
  const fetchProvider = options.fetchProvider ?? providerFetch
  let accountingBoundary = options.accountingBoundary

  return async (input, init = {}) => {
    const rawUrl = typeof input === 'string' || input instanceof URL ? input.toString() : input.url
    if (!tenantId) {
      throw new AccountedProviderCallError(
        'PROVIDER_TENANT_CONTEXT_REQUIRED',
        'Provider transport requires explicit tenant context before egress.'
      )
    }
    let policy = await policyResolver.resolveForTenant(tenantId, rawUrl)
    const url = new URL(rawUrl)
    let serializedBody = bodyText(init.body)
    let request = bodyRecord(serializedBody)
    const provider = options.accounting?.provider?.trim() || inferredProvider(url)
    // A released server's selection id stands in for its key. It never leaves this process.
    const bearer = new Headers(init.headers).get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    const selected = parseChatModelSelection(bearer)
    if (selected) {
      if (!request || ![selected.nativeModel, selected.selectionModel].includes(String(request.model))) {
        throw new AccountedProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH',
          'The request does not name the selected local model. Nothing was sent.')
      }
      request = { ...request, model: selected.nativeModel }
      serializedBody = JSON.stringify(request)
      const headers = new Headers(init.headers)
      headers.delete('authorization')
      headers.delete('content-length')
      init = { ...init, headers, body: serializedBody }
    }
    const model =
      selected?.nativeModel ||
      options.accounting?.model?.trim() ||
      (typeof request?.model === 'string' ? request.model.trim() : '') ||
      'unknown'
    const maxOutputTokens =
      nonNegativeInteger(request?.max_output_tokens) ?? nonNegativeInteger(request?.max_completion_tokens) ??
      nonNegativeInteger(request?.max_tokens)
    // A text-generation call without a request limit is reserved at the empirical bound (see
    // estimates.ts). Every other body without a limit — speech, rerank, search — keeps the unknown
    // estimate it always had; a token bound would be a guess about a different kind of call.
    const textGeneration = /\/(chat\/completions|responses|messages)$/.test(url.pathname)
    const estimate =
      serializedBody && request && (maxOutputTokens !== null || textGeneration)
        ? conservativeTextTokenReservation(serializedBody, maxOutputTokens)
        : { quantity: null, complete: false }
    const streamRequested = request?.stream === true
    let providerInit = init
    if (streamRequested && url.pathname.endsWith('/chat/completions') && request) {
      const existingOptions = record(request.stream_options)
      request = {
        ...request,
        stream_options: { ...(existingOptions ?? {}), include_usage: true },
      }
      serializedBody = JSON.stringify(request)
      const headers = new Headers(init.headers)
      headers.delete('content-length')
      providerInit = { ...init, headers, body: serializedBody }
    }
    // Buffered SDK generations use the SAME gateway plan/dispatcher as chat. Delegate before
    // transport accounting: only the dispatcher owns physical attempts and their settlement.
    // Real accounting owners supply the same ledger/budget and stable admission identity.
    // Unsupported custom boundaries keep their existing execution path.
    const sdkMessages = request?.messages
    if (['openai', 'openrouter', 'deepseek', 'qwen', 'tokenplan', 'zai'].includes(provider) &&
        url.pathname.endsWith('/chat/completions') && !streamRequested && request &&
        (!options.accountingBoundary || options.accountingBoundary.createDispatcherAccounting) &&
        options.accounting?.actorUserId && options.accounting.credentialId &&
        typeof request.model === 'string' && !request.tools && !request.functions &&
        Array.isArray(sdkMessages) && sdkMessages.every(message => {
          const item = record(message)
          return item && ['system', 'user', 'assistant'].includes(String(item.role)) &&
            typeof item.content === 'string'
        })) {
      const [{ AIModelGateway }, { createProviderClientDispatcher },
        { aiModelRuntimeResolver }, { getProviderModelCapability, resolveWireModelAlias }] = await Promise.all([
        import('../ai-runtime/gateway/AIModelGateway'),
        import('../ai-runtime/gateway/capturingProviderClientDispatcher'),
        import('./AIModelRuntimeResolver'),
        import('../ai-runtime/capabilities/modelRegistry'),
      ])
      const timeoutSignal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
      const callerSignal = init.signal ?? (input instanceof Request ? input.signal : undefined)
      const signals = [callerSignal, timeoutSignal].filter((signal): signal is AbortSignal => Boolean(signal))
      const protocol = options.accounting.protocol || inferredProtocol(url, provider)
      const primaryCapability = getProviderModelCapability({ provider, model: request.model })
      const primaryNativeModel = primaryCapability?.nativeModel ??
        resolveWireModelAlias(provider, request.model)
      // Existing SDK callers can carry the legacy provider-qualified model. Normalize only its
      // registered wire identity; every message, cap and other request field stays unchanged.
      // The dispatcher unpacks a selection id into the exact credential and the server's own name.
      const sdkRequest = selected ? { ...request, model: selected.selectionModel }
        : primaryNativeModel === request.model ? request : { ...request, model: primaryNativeModel }
      // Match the dispatcher's existing credential identity without inventing catalog admission.
      // Token Plan's legacy provider-qualified identity keeps it separate from the Qwen API.
      const primaryCredentialModel = selected?.selectionModel ?? (primaryCapability?.nativeModel
        ? primaryCapability.model : primaryNativeModel)
      const primaryCredentialId = options.accounting.credentialId
      const owner = options.accountingBoundary?.createDispatcherAccounting?.()
      let successfulAttemptId: string | undefined
      const dispatcher = createProviderClientDispatcher({ ...owner?.dependencies,
        credentialResolver: { resolveCredentialForModel: async input => {
          const runtime = await aiModelRuntimeResolver.resolveCredentialForModel(input)
          // Only the native SDK primary needs this compatibility pin. Explicit fallback catalog
          // selections retain the canonical resolver's catalog activation and pricing metadata.
          if (input.model !== primaryCredentialModel) return runtime
          const resolvedNativeModel = provider === 'tokenplan' && runtime.model.startsWith('tokenplan/')
            ? runtime.model.slice('tokenplan/'.length) : runtime.model
          if (runtime.tenant_id !== tenantId || runtime.credentialId !== primaryCredentialId ||
              runtime.provider_name !== provider ||
              resolveWireModelAlias(provider, resolvedNativeModel) !== resolveWireModelAlias(provider, primaryNativeModel)) {
            throw Object.assign(new Error('SDK primary credential binding changed.'), {
              code: 'SDK_PRIMARY_CREDENTIAL_BINDING_CHANGED' })
          }
          // Keep the legacy runtime.model identity (including tokenplan/) and absence of
          // selection_model. The dispatcher sends/records the original native request.model.
          return runtime
        } },
        newAttemptId: () => {
          successfulAttemptId = owner?.dependencies.newAttemptId?.() ?? randomUUID()
          return successfulAttemptId
        },
        egressPolicyResolver: policyResolver,
        fetchProvider: (endpoint, providerRequestInit, transportOptions) => fetchProvider(endpoint,
          providerRequestInit, { ...transportOptions,
            ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}) }) })
      const payload = await new AIModelGateway(dispatcher).generateSdkCompletion({ request: sdkRequest, provider,
        protocol,
        credentialId: options.accounting.credentialId,
        signal: signals.length ? AbortSignal.any(signals) : undefined,
        ...(options.recheckSource ? { recheckSource: () => options.recheckSource!().catch(error => { throw new SourceRecheckError(error) }) } : {}),
        runtimeContext: { tenant_id: tenantId, user_id: options.accounting.actorUserId,
          runtime_key: options.accounting.runtimeKey || options.accounting.workload || 'unclassified.provider-transport',
          lane: options.accounting.lane || 'provider-http', trace_id: randomUUID(),
          metadata: { workload: options.accounting.workload || 'unclassified.provider-transport',
            logical_request_id: options.accounting.logicalRequestId ?? owner?.primaryAttemptId,
            job_id: options.accounting.jobId, batch_item_id: options.accounting.batchItemId,
            message_id: options.accounting.messageId,
            ...(owner ? { provider_attempt_idempotency_key: owner.primaryAttemptId } : {}) } },
      })
      if (successfulAttemptId) options.onProviderAttemptSettled?.(successfulAttemptId)
      return new Response(JSON.stringify(payload), { status: 200,
        headers: { 'content-type': 'application/json' } })
    }
    let endpointMode: FossProviderEndpointMode | undefined
    if (selected) {
      const { aiModelRuntimeResolver } = await import('./AIModelRuntimeResolver')
      const runtime = await aiModelRuntimeResolver.resolveCredentialForModel({ tenantId,
        userId: options.accounting?.actorUserId ?? null, model: selected.selectionModel, credentialMode: 'transport' })
      endpointMode = runtime.approvedEndpointMode
      if (!endpointMode || !runtime.baseURL ||
          (endpointMode === 'custom' && options.accounting?.credentialId && runtime.credentialId !== options.accounting.credentialId) ||
          url.href !== `${runtime.baseURL.replace(/\/+$/, '')}/chat/completions`) {
        throw new AccountedProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH',
          'The request does not go to the released address of the selected local model. Nothing was sent.')
      }
      policy = await resolveFossProviderPolicy(endpointMode, tenantId, runtime.baseURL, policyResolver).catch(async (error: unknown) => {
        await emitProviderFailure({ tenantId, actorUserId: options.accounting?.actorUserId ?? null, provider, model,
          credentialId: options.accounting?.credentialId ?? null, workload: options.accounting?.workload || 'unknown',
          localModel: { mode: endpointMode }, error })
        throw error
      })
      if (endpointMode === 'custom') {
        if (!runtime.apiKey) throw new AccountedProviderCallError('PROVIDER_MODEL_BINDING_MISMATCH',
          'The selected provider credential is missing.')
        const headers = new Headers(providerInit.headers)
        headers.set('authorization', `Bearer ${runtime.apiKey}`)
        providerInit = { ...providerInit, headers }
      }
    }
    accountingBoundary ??= new ProviderAttemptAccounting(getDatabase())

    try {
      return await accountingBoundary.execute<Response>({
        tenantId,
        actorUserId: options.accounting?.actorUserId,
        servicePrincipal: options.accounting?.servicePrincipal || 'core-provider-transport',
        logicalRequestId: options.accounting?.logicalRequestId,
        jobId: options.accounting?.jobId,
        batchItemId: options.accounting?.batchItemId,
        messageId: options.accounting?.messageId,
        workload: options.accounting?.workload || 'unclassified.provider-transport',
        runtimeKey: options.accounting?.runtimeKey || 'unclassified.provider-transport',
        lane: options.accounting?.lane || 'provider-http',
        provider: endpointMode === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : provider,
        model,
        credentialId: options.accounting?.credentialId,
        protocol: options.accounting?.protocol || inferredProtocol(url, provider),
        endpoint: rawUrl,
        timeoutMs: options.timeoutMs ?? 120_000,
        reservationEstimate: options.accounting?.reservationEstimate ?? {
          sku: 'usage_total',
          unit: 'token',
          quantity: estimate.quantity,
          complete: estimate.complete,
        },
        streamRequested,
        requestCount: options.accounting?.protocol === 'provider_control_plane' ? 1 : undefined,
        ...(endpointMode ? { localModel: { mode: endpointMode } } : {}),
        execute: async (lifecycle) => {
          // Diagnostic file capture (Demo only, see providerPayloadCapture.ts). Body text only:
          // `providerInit.headers` carries the provider key and is never passed on.
          let payloadCapture: ProviderPayloadCaptureHandle | null = null
          try {
            const captureInput = {
              textGeneration,
              serializedBody,
              labels: [
                options.accounting?.workload,
                options.accounting?.runtimeKey,
                options.accounting?.lane,
                options.accounting?.protocol,
              ],
            }
            if (payloadCaptureEligible(captureInput)) {
              payloadCapture = beginProviderPayloadCapture(
                {
                  attemptId: lifecycle.attemptId,
                  logicalRequestId: options.accounting?.logicalRequestId ?? null,
                  tenantId,
                  workload: options.accounting?.workload || 'unclassified.provider-transport',
                  runtimeKey: options.accounting?.runtimeKey || 'unclassified.provider-transport',
                  lane: options.accounting?.lane || 'provider-http',
                  transport: 'protected_sdk_fetch',
                  provider,
                  requestedModel: model,
                  resolvedModel: typeof request?.model === 'string' ? request.model : null,
                  endpointHost: url.host,
                  endpointPath: url.pathname,
                  jobId: options.accounting?.jobId ?? null,
                  startedAt: new Date(),
                },
                captureInput.serializedBody
              )
            }
          } catch {
            payloadCapture = null
          }
          let response: Response
          try {
            response = await fetchProvider(rawUrl, providerInit, {
              tenantId,
              attemptId: lifecycle.attemptId,
              providerBudgetAdmission: lifecycle.providerBudgetAdmission,
              policy: policy ?? undefined,
              timeoutMs: options.timeoutMs,
              maxBytes: options.maxBytes,
              ...(options.streamResponse === true ? { streamResponse: true } : {}),
            })
          } catch (error) {
            try {
              payloadCapture?.finish(providerPayloadErrorIdentity(error))
            } catch {
              // The provider error below is the one the caller needs.
            }
            throw error
          }
          if (payloadCapture) {
            if (streamRequested && response.ok) {
              // A streamed answer is consumed by the SDK chunk by chunk; only the request is kept.
              payloadCapture.finish({ httpStatus: response.status, responseSkipped: 'stream' })
            } else {
              captureProviderResponseCopy(payloadCapture, response)
            }
          }
          if (!response.ok && response.status === 402) {
            const raw = await response.clone().text().catch(() => '')
            let payload: unknown = raw
            try { payload = JSON.parse(raw) } catch { /* Some providers return a plain-text 402. */ }
            const headers = new Headers(providerInit.headers)
            const authorization = headers.get('authorization')?.replace(/^(?:Bearer|Basic)\s+/i, '')
            const secrets = [authorization, headers.get('x-api-key'), headers.get('x-goog-api-key')]
              .filter((value): value is string => Boolean(value))
            const message = redactProviderErrorMessage(providerErrorMessage(payload), secrets)
            const error = record(record(payload)?.error)
            const symbolic = error?.status ?? error?.code ?? error?.type
            throw new AccountedProviderHttpResponseError(response, {
              message, errorStatus: typeof symbolic === 'string' ? symbolic : null,
            })
          }
          if (!response.ok) throw new AccountedProviderHttpResponseError(response)
          if (streamRequested) {
            if (!response.body) {
              await lifecycle.completeStream({ response })
              return { value: response, response, deferredTerminal: true }
            }
            return {
              value: streamingResponse(response, lifecycle),
              response,
              deferredTerminal: true,
            }
          }
          let usagePayload: unknown
          let reportedModel: string | null = null
          if (response.headers.get('content-type')?.includes('application/json')) {
            try {
              usagePayload = await response.clone().json()
              const record =
                usagePayload && typeof usagePayload === 'object' && !Array.isArray(usagePayload)
                  ? (usagePayload as Record<string, unknown>)
                  : null
              reportedModel = typeof record?.model === 'string' ? record.model : null
            } catch {
              usagePayload = undefined
            }
          }
          return { value: response, response, usagePayload, reportedModel }
        },
      })
    } catch (error) {
      if (error instanceof AccountedProviderHttpResponseError) return error.response
      throw error
    }
  }
}
