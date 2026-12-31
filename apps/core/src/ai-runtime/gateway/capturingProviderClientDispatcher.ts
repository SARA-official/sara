import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { providerFetch, type ProviderFetchOptions } from '../../services/providerEgress'
import type { SaraToolRuntimeContext } from '../tools'
import {
  ProviderClientDispatcher,
  type ProviderClientDispatcherDependencies,
} from './ProviderClientDispatcher'
import {
  beginProviderPayloadCapture,
  captureProviderResponseCopy,
  isProviderPayloadCaptureEnabled,
  providerPayloadErrorIdentity,
  type ProviderPayloadAttemptIdentity,
  type ProviderPayloadCaptureHandle,
  type ProviderPayloadStoredRequest,
} from './providerPayloadCapture'
import type { ProviderRequest } from './types'

/**
 * Wires the provider payload file capture into the gateway dispatcher WITHOUT editing
 * `ProviderClientDispatcher.ts`, which is a sealed Demo worker source pin. The dispatcher already
 * takes its transport (`fetchProvider`) and its attempt-id source (`newAttemptId`) as
 * dependencies, so the capture rides on those two seams:
 *
 * - `fetchProvider` is called exactly once per physical attempt, inside `attempt()`, with the
 *   exact body string that goes on the wire. Only `init.body` is read; `init.headers` (which
 *   carries the provider key) and the URL query are never touched.
 * - `newAttemptId` is called by `attempt()` immediately before the ledger row is written, so the
 *   last id handed out inside one `call()` is the `ai_provider_attempt` id of the attempt whose
 *   fetch follows.
 *
 * The identifiers of the logical call (run, thread, tenant, workload) travel from `call()` to the
 * transport through an AsyncLocalStorage scope. Outside the capture environment the factory
 * returns the plain dispatcher unless a caller explicitly observes capture availability.
 */

export interface ProviderPayloadRequestCapture {
  identity: ProviderPayloadAttemptIdentity
  status: 'stored' | 'disabled' | 'unavailable'
  storedRequest: ProviderPayloadStoredRequest | null
}
type RequestCaptureObserver = (capture: ProviderPayloadRequestCapture) => Promise<void>

interface CaptureCallScope {
  observer?: RequestCaptureObserver
  captureEnabled: boolean
  runtimeContext: SaraToolRuntimeContext
  provider: string | null
  requestedModel: string | null
  lastAttemptId: string | null
  fetchCount: number
}

const callScope = new AsyncLocalStorage<CaptureCallScope>()

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** The model named in the body that is actually sent (a fallback attempt rebuilds the request). */
function modelInBody(body: string): string | null {
  const match = /"model":"([^"\\]{1,200})"/.exec(body)
  return match ? match[1] : null
}

function attemptIdentity(
  scope: CaptureCallScope,
  url: string,
  body: string,
  options: ProviderFetchOptions | undefined
): ProviderPayloadAttemptIdentity {
  const context = scope.runtimeContext
  const metadata: Record<string, unknown> = (context.metadata ?? {}) as Record<string, unknown>
  const sequence = scope.fetchCount
  scope.fetchCount += 1
  let endpointHost: string | null = null
  let endpointPath: string | null = null
  try {
    const parsed = new URL(url)
    // Host and path only. The query string is never recorded.
    endpointHost = parsed.host
    endpointPath = parsed.pathname
  } catch {
    endpointHost = null
  }
  const attemptId = text(options?.attemptId) ?? scope.lastAttemptId
  return {
    attemptId,
    logicalRequestId:
      text(metadata.logical_request_id) ??
      text(metadata.request_id) ??
      text(context.trace_id) ??
      text(context.run_id) ??
      attemptId,
    traceId: text(context.trace_id),
    runId: text(context.run_id),
    threadId: text(context.thread_id),
    tenantId: text(context.tenant_id),
    workload: text(metadata.workload) ?? text(context.runtime_key),
    runtimeKey: text(context.runtime_key),
    lane: text(context.lane),
    transport: 'gateway_dispatcher',
    provider: scope.provider,
    requestedModel: scope.requestedModel,
    resolvedModel: modelInBody(body),
    endpointHost,
    endpointPath,
    jobId: text(metadata.job_id),
    toolRound: integer(metadata.tool_round) ?? integer(metadata.provider_tool_round),
    retryNumber:
      (integer(metadata.provider_retry_number) ?? integer(metadata.retry_number) ?? 0) + sequence,
    startedAt: new Date(),
  }
}

async function capturingProviderFetch(
  url: string,
  init: RequestInit,
  options: ProviderFetchOptions | undefined,
  fetchProvider: NonNullable<ProviderClientDispatcherDependencies['fetchProvider']>
): Promise<Response> {
  let handle: ProviderPayloadCaptureHandle | null = null
  const scope = callScope.getStore()
  let identity: ProviderPayloadAttemptIdentity | null = null
  try {
    if (scope && typeof init.body === 'string') {
      identity = attemptIdentity(scope, url, init.body, options)
      handle = beginProviderPayloadCapture(identity, init.body)
    }
  } catch {
    handle = null
  }
  if (scope?.observer && identity) {
    let storedRequest: ProviderPayloadStoredRequest | null = null
    try {
      // Observe the existing capture's write, without reconstructing or duplicating its body.
      storedRequest = await handle?.requestReceipt() ?? null
    } catch {
      // Capture is diagnostic; its own failure is represented by an absent pointer.
    }
    // An explicitly installed observer can own a lease/access fence. Preserve its rejection
    // before egress, as the memory pass's pre-dispatch callback did before this pointer change.
    try {
      await scope.observer({ identity, storedRequest,
        status: storedRequest ? 'stored' : scope.captureEnabled ? 'unavailable' : 'disabled' })
    } catch (error) {
      try { handle?.finish(providerPayloadErrorIdentity(error)) } catch { /* Capture cannot mask the fence. */ }
      throw error
    }
  }
  let response: Response
  try {
    response = await fetchProvider(url, init, options)
  } catch (error) {
    try {
      handle?.finish(providerPayloadErrorIdentity(error))
    } catch {
      // The provider error below is the one the caller needs.
    }
    throw error
  }
  if (handle) captureProviderResponseCopy(handle, response)
  return response
}

/**
 * The dispatcher every gateway call site constructs. Identical to `new ProviderClientDispatcher()`
 * unless provider capture is enabled (Demo only), or an internal caller observes capture availability.
 */
export function createProviderClientDispatcher(
  dependencies: ProviderClientDispatcherDependencies = {},
  observer?: RequestCaptureObserver
): ProviderClientDispatcher {
  let captureEnabled = false
  try {
    captureEnabled = isProviderPayloadCaptureEnabled()
  } catch {
    captureEnabled = false
  }
  if (!captureEnabled && !observer) return new ProviderClientDispatcher(dependencies)

  class CapturingProviderClientDispatcher extends ProviderClientDispatcher {
    constructor() {
      super({
        ...dependencies,
        fetchProvider: (url, init, options) => capturingProviderFetch(
          url, init, options, dependencies.fetchProvider ?? providerFetch),
        newAttemptId: () => {
          const attemptId = dependencies.newAttemptId?.() ?? randomUUID()
          const scope = callScope.getStore()
          if (scope) scope.lastAttemptId = attemptId
          return attemptId
        },
      })
    }

    override call(
      input: Parameters<ProviderClientDispatcher['call']>[0]
    ): ReturnType<ProviderClientDispatcher['call']> {
      let scope: CaptureCallScope | null = null
      try {
        const request: ProviderRequest = input.providerRequest
        scope = {
          observer,
          captureEnabled,
          runtimeContext: input.runtime_context,
          provider: text(request.provider),
          requestedModel: text(request.request.model),
          lastAttemptId: null,
          fetchCount: 0,
        }
      } catch {
        scope = null
      }
      if (!scope) return super.call(input)
      const captureScope = scope
      // Each call owns its AsyncLocalStorage scope; dispatcher attempts are sequential within
      // that call. Update only after the alternate request is built, before its physical fetch.
      const failover = input.failover
        ? {
            ...input.failover,
            buildRequest: async () => {
              const request = await input.failover!.buildRequest()
              captureScope.provider = text(request.provider)
              return request
            },
          }
        : undefined
      return callScope.run(captureScope, () => super.call({ ...input, failover }))
    }
  }

  return new CapturingProviderClientDispatcher()
}
