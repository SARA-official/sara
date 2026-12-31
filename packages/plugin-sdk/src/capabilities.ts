import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  CAPABILITY_RPC_V1_RESULT_SCHEMAS,
  CapabilityRpcRequestV1Schema,
  MAX_RPC_PARALLELISM,
  RpcIdSchema,
  SecretReferenceResolutionContextV1Schema,
  secretReferenceV1MatchesContextShape,
  validateCapabilityRpcResponseV1,
  type CapabilityMethodV1,
  type CapabilityRpcParamsV1For,
  type CapabilityRpcRequestV1,
  type CapabilityRpcResultV1For,
  type SecretReferenceResolutionContextV1,
} from '@sara/plugin-contracts'
import { abortError, PluginSdkError } from './errors'
import { CapabilityFrameDecoder, encodeCapabilityRequestFrame } from './framing'

export type CapabilityMethod = CapabilityMethodV1

export interface CapabilityCallOptions {
  readonly signal?: AbortSignal
  readonly deadlineAt?: number
}

export interface CapabilityClientOptions {
  readonly request: Writable
  readonly response: Readable
  readonly idFactory?: () => string
  readonly maximumPending?: number
  /**
   * Invocation-bound context used only to reject secret references from another invocation.
   * This structural check is not proof of issuance; the broker owns that private authority.
   */
  readonly secretReferenceContext?: SecretReferenceResolutionContextV1
}

interface PendingRequest {
  readonly request: CapabilityRpcRequestV1
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly cleanup: () => void
}

const waitForDrain = (stream: Writable): Promise<void> =>
  new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      stream.off('finish', onFinish)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('Capability request channel closed before draining.'))
    }
    const onFinish = (): void => {
      cleanup()
      reject(new Error('Capability request channel ended before draining.'))
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
    stream.once('finish', onFinish)
  })

export class CapabilityClient {
  readonly #request: Writable
  readonly #response: Readable
  readonly #idFactory: () => string
  readonly #maximumPending: number
  readonly #secretReferenceContext: SecretReferenceResolutionContextV1 | undefined
  readonly #pending = new Map<string, PendingRequest>()
  readonly #settledIds = new Set<string>()
  readonly #settledOrder: string[] = []
  /**
   * Per-method operation sequence assigned to every issued request (first call of a method = 1,
   * second = 2, ...). RPC IDs legitimately change between attempt retries, so this child-stable
   * tag — not the RPC ID — carries replay identity: a deterministic plugin re-executing after a
   * retry reissues the same per-method sequence and the broker replays its committed results.
   * The counter restarts on every child bootstrap by construction (one client per bootstrap).
   */
  readonly #operationSequenceByMethod = new Map<CapabilityMethodV1, number>()
  #writeChain = Promise.resolve()
  #closedError: PluginSdkError | undefined
  readonly #onRequestError = (error: Error): void => this.#fail(error)
  readonly #onRequestClose = (): void => this.close()

  constructor(options: CapabilityClientOptions) {
    this.#request = options.request
    this.#response = options.response
    this.#idFactory = options.idFactory ?? (() => `rpc_${randomUUID()}`)
    this.#maximumPending = options.maximumPending ?? MAX_RPC_PARALLELISM
    this.#secretReferenceContext =
      options.secretReferenceContext === undefined
        ? undefined
        : SecretReferenceResolutionContextV1Schema.parse(options.secretReferenceContext)
    if (
      !Number.isSafeInteger(this.#maximumPending) ||
      this.#maximumPending < 1 ||
      this.#maximumPending > MAX_RPC_PARALLELISM
    ) {
      throw new RangeError(`maximumPending must be between 1 and ${MAX_RPC_PARALLELISM}`)
    }
    this.#request.on('error', this.#onRequestError)
    this.#request.on('close', this.#onRequestClose)
    this.#request.on('finish', this.#onRequestClose)
    if (this.#request.destroyed || this.#request.writableEnded) this.close()
    void this.#consumeResponses()
  }

  get pendingCount(): number {
    return this.#pending.size
  }

  async call<const M extends CapabilityMethodV1>(
    method: M,
    params: CapabilityRpcParamsV1For<M>,
    options: CapabilityCallOptions = {}
  ): Promise<CapabilityRpcResultV1For<M>> {
    if (this.#closedError) throw this.#closedError
    if (this.#pending.size >= this.#maximumPending) {
      throw new PluginSdkError(
        'PLUGIN_RATE_LIMITED',
        'Too many capability requests are pending.',
        true
      )
    }
    if (options.signal?.aborted) throw abortError()
    if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt)) {
      throw new RangeError('deadlineAt must be a finite epoch timestamp.')
    }
    if (options.deadlineAt !== undefined && options.deadlineAt <= Date.now()) {
      throw new PluginSdkError('PLUGIN_DISPATCH_TIMEOUT', 'Capability request deadline elapsed.')
    }

    const operationSequence = (this.#operationSequenceByMethod.get(method) ?? 0) + 1
    this.#operationSequenceByMethod.set(method, operationSequence)
    const parsedRequest = CapabilityRpcRequestV1Schema.safeParse({
      v: 1,
      id: this.#idFactory(),
      method,
      operation_sequence: operationSequence,
      params,
    })
    if (!parsedRequest.success) {
      throw new PluginSdkError('PLUGIN_VALIDATION_FAILED', 'Capability request is invalid.')
    }
    const request = parsedRequest.data
    if (this.#pending.has(request.id) || this.#settledIds.has(request.id)) {
      throw new PluginSdkError('PLUGIN_PROTOCOL_UNSUPPORTED', 'Capability request ID was reused.')
    }

    return new Promise<CapabilityRpcResultV1For<M>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => this.#settleLocally(request.id, abortError())
      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      this.#pending.set(request.id, {
        request,
        resolve: (value) => resolve(value as CapabilityRpcResultV1For<M>),
        reject,
        cleanup,
      })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.deadlineAt !== undefined) {
        const deadlineAt = options.deadlineAt
        const expireAtDeadline = (): void => {
          const remaining = deadlineAt - Date.now()
          if (remaining > 0) {
            timer = setTimeout(expireAtDeadline, Math.min(remaining, 2_147_483_647))
            return
          }
          this.#settleLocally(
            request.id,
            new PluginSdkError('PLUGIN_DISPATCH_TIMEOUT', 'Capability request deadline elapsed.')
          )
        }
        expireAtDeadline()
      }
      this.#writeChain = this.#writeChain
        .then(() => this.#write(request))
        .catch((error: unknown) => this.#fail(error))
    })
  }

  close(): void {
    this.#fail(
      new PluginSdkError('PLUGIN_RUNNER_CRASH', 'Capability transport closed unexpectedly.', true)
    )
  }

  async #write(request: CapabilityRpcRequestV1): Promise<void> {
    if (this.#closedError || !this.#pending.has(request.id)) return
    if (!this.#request.write(encodeCapabilityRequestFrame(request)))
      await waitForDrain(this.#request)
  }

  async #consumeResponses(): Promise<void> {
    const decoder = new CapabilityFrameDecoder()
    try {
      for await (const chunk of this.#response) {
        if (!(chunk instanceof Uint8Array)) {
          throw new PluginSdkError(
            'PLUGIN_PROTOCOL_UNSUPPORTED',
            'Capability response transport returned a non-byte chunk.'
          )
        }
        for (const value of decoder.push(chunk)) this.#receive(value)
      }
      decoder.finish()
      this.close()
    } catch (error) {
      this.#fail(error)
    }
  }

  #receive(value: unknown): void {
    const candidateId =
      typeof value === 'object' && value !== null && 'id' in value
        ? RpcIdSchema.safeParse(value.id)
        : { success: false as const }
    if (!candidateId.success) {
      this.#fail(
        new PluginSdkError('PLUGIN_PROTOCOL_UNSUPPORTED', 'Capability response is invalid.')
      )
      return
    }
    const pending = this.#pending.get(candidateId.data)
    if (!pending) {
      if (this.#settledIds.has(candidateId.data)) return
      this.#fail(
        new PluginSdkError('PLUGIN_PROTOCOL_UNSUPPORTED', 'Capability response ID is unknown.')
      )
      return
    }
    const validated = validateCapabilityRpcResponseV1(pending.request, value)
    if (!validated.success) {
      this.#fail(
        new PluginSdkError('PLUGIN_PROTOCOL_UNSUPPORTED', 'Capability response is invalid.')
      )
      return
    }
    const response = validated.data
    if (
      response.ok &&
      pending.request.method === 'secrets.get.v1' &&
      (this.#secretReferenceContext === undefined ||
        !secretReferenceV1MatchesContextShape(response.result, this.#secretReferenceContext))
    ) {
      this.#fail(
        new PluginSdkError(
          'PLUGIN_PROTOCOL_UNSUPPORTED',
          'Secret reference does not match the invocation context.'
        )
      )
      return
    }
    this.#pending.delete(response.id)
    pending.cleanup()
    this.#rememberSettled(response.id)
    if (response.ok) {
      const result = CAPABILITY_RPC_V1_RESULT_SCHEMAS[pending.request.method].parse(response.result)
      pending.resolve(result)
    } else {
      pending.reject(
        new PluginSdkError(response.error.code, response.error.message, response.error.retryable)
      )
    }
  }

  #settleLocally(id: string, error: PluginSdkError): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    pending.cleanup()
    this.#rememberSettled(id)
    pending.reject(error)
  }

  #rememberSettled(id: string): void {
    this.#settledIds.add(id)
    this.#settledOrder.push(id)
    if (this.#settledOrder.length > 256) {
      const oldest = this.#settledOrder.shift()
      if (oldest) this.#settledIds.delete(oldest)
    }
  }

  #fail(error: unknown): void {
    if (this.#closedError) return
    this.#closedError =
      error instanceof PluginSdkError
        ? error
        : new PluginSdkError('PLUGIN_RUNNER_CRASH', 'Capability transport failed.', true)
    for (const [id, pending] of this.#pending) {
      pending.cleanup()
      pending.reject(this.#closedError)
      this.#rememberSettled(id)
    }
    this.#pending.clear()
  }
}
