import { randomBytes } from 'node:crypto'

import {
  CapabilityRpcRequestV1Schema,
  NetworkFetchV1ResultSchema,
  RpcIdSchema,
  SECRET_HANDLE_V1_ENTROPY_BYTES,
  SECRET_HANDLE_V1_PREFIX,
  SecretReferenceV1Schema,
  UuidSchema,
  secretReferenceV1MatchesContextShape,
  validateCapabilityRpcResponseV1,
  type CapabilityMethodV1,
  type CapabilityRpcRequestV1,
  type CapabilityRpcResponse,
  type JsonValue,
  type PluginErrorCode,
  type SecretReferenceV1,
} from '@sara/plugin-contracts'

import { authorizeCapabilityRequest } from './authorization'
import { BrokerNetworkPolicyError, executeNetworkFetch } from './network-policy'
import {
  BrokerStoragePolicyError,
  executeStorageQuery,
  executeStorageTransaction,
  resolveTrustedStorageScope,
  type ResolvedStorageScope,
} from './storage-policy'
import {
  buildBrokerIdempotencyRecord,
  brokerVerifiedSubject,
  BrokerIdempotencyConflictError,
  BrokerIndeterminateExecutionError,
  canonicalInvocationIdempotencyKey,
  isBrokerInvocationContext,
  sha256BrokerIdempotencyKey,
  sha256BrokerIdempotencyRecord,
  type BrokerAuditEvent,
  type BrokerHandlerResult,
  type BrokerInvocationContext,
  type BrokerPorts,
  type BrokerRequestFor,
  type BrokerRouteOutcome,
} from './types'
import { SensitiveValueTracker } from '../sensitive-values'

type PreparedBrokerPolicy =
  | { readonly kind: 'ordinary'; readonly authorityIdentity: null }
  | {
      readonly kind: 'network_policy'
      readonly authorityIdentity: JsonValue
      readonly revealBearerToken: (() => string) | null
    }
  | {
      readonly kind: 'event_namespace'
      readonly authorityIdentity: JsonValue
    }
  | {
      readonly kind: 'storage_scope'
      readonly authorityIdentity: JsonValue
      readonly resolved: ResolvedStorageScope
    }

type BrokerHandler<M extends CapabilityMethodV1> = (
  request: BrokerRequestFor<M>,
  context: BrokerInvocationContext,
  assertFinalAuthorization: () => Promise<void>,
  preparedPolicy: PreparedBrokerPolicy
) => Promise<BrokerHandlerResult>

type BrokerHandlers = {
  readonly [M in CapabilityMethodV1]: BrokerHandler<M>
}

interface BrokerRegistry {
  prepare(
    request: BrokerRequestFor<CapabilityMethodV1>,
    context: BrokerInvocationContext
  ): Promise<PreparedBrokerPolicy>
  execute(
    request: BrokerRequestFor<CapabilityMethodV1>,
    context: BrokerInvocationContext,
    assertFinalAuthorization: () => Promise<void>,
    preparedPolicy: PreparedBrokerPolicy
  ): Promise<BrokerHandlerResult>
  assertResultContained(
    request: BrokerRequestFor<CapabilityMethodV1>,
    context: BrokerInvocationContext,
    result: BrokerHandlerResult
  ): void
  destroyInvocation(context: BrokerInvocationContext): void
}

class BrokerSecretMissingError extends Error {
  readonly name = 'BrokerSecretMissingError'
}

class BrokerCorePolicyError extends Error {
  readonly name = 'BrokerCorePolicyError'
}

const ordinary = (result: unknown): BrokerHandlerResult => ({ result, sensitiveValues: [] })

const validatedSecretValue = (value: unknown): string => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new BrokerCorePolicyError('Secret adapter returned a malformed result.')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null)
    throw new BrokerCorePolicyError('Secret adapter returned a malformed result.')
  const keys = Reflect.ownKeys(value)
  if (keys.length !== 1 || keys[0] !== 'value')
    throw new BrokerCorePolicyError('Secret adapter returned a malformed result.')
  const descriptor = Object.getOwnPropertyDescriptor(value, 'value')
  if (
    descriptor === undefined ||
    !('value' in descriptor) ||
    !descriptor.enumerable ||
    typeof descriptor.value !== 'string'
  )
    throw new BrokerCorePolicyError('Secret adapter returned a malformed result.')
  return descriptor.value
}

const requiredStoragePolicy = (prepared: PreparedBrokerPolicy): ResolvedStorageScope => {
  if (prepared.kind !== 'storage_scope') {
    throw new BrokerStoragePolicyError('Storage scope was not prepared.')
  }
  return prepared.resolved
}

const prepareRegisteredCapability = async (
  request: BrokerRequestFor<CapabilityMethodV1>,
  context: BrokerInvocationContext,
  ports: BrokerPorts,
  resolveBearerToken: (
    reference: SecretReferenceV1,
    context: BrokerInvocationContext
  ) => () => string
): Promise<PreparedBrokerPolicy> => {
  if (request.method === 'storage.query.v1' || request.method === 'storage.transaction.v1') {
    const resolved = await resolveTrustedStorageScope(context, ports.storageScopes)
    return {
      kind: 'storage_scope',
      authorityIdentity: resolved.policyAuthority,
      resolved,
    }
  }
  if (request.method === 'events.emit.v1') {
    const namespace = `plugin.${context.pluginSlug}.`
    if (!request.params.type.startsWith(namespace)) {
      throw new BrokerCorePolicyError(
        'Emitted event type is outside the installed plugin namespace.'
      )
    }
    return {
      kind: 'event_namespace',
      authorityIdentity: { kind: 'event_namespace', namespace },
    }
  }
  if (request.method === 'network.fetch.v1') {
    return {
      kind: 'network_policy',
      authorityIdentity: { kind: 'network_policy', policy_version: 1 },
      revealBearerToken:
        request.params.authorization === undefined
          ? null
          : resolveBearerToken(request.params.authorization.secret_reference, context),
    }
  }
  return { kind: 'ordinary', authorityIdentity: null }
}

const executeRegisteredCapability = (
  handlers: BrokerHandlers,
  request: Parameters<BrokerHandler<CapabilityMethodV1>>[0],
  context: BrokerInvocationContext,
  assertFinalAuthorization: () => Promise<void>,
  preparedPolicy: PreparedBrokerPolicy
): Promise<BrokerHandlerResult> => {
  switch (request.method) {
    case 'runtime.log.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'storage.query.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'storage.transaction.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'secrets.get.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'network.fetch.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'events.emit.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'core.tasks.read.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'core.tasks.command.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'core.notifications.create.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'core.entities.open_link.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
    case 'core.ai.generate.v1':
      return handlers[request.method](request, context, assertFinalAuthorization, preparedPolicy)
  }
}

interface IssuedSecret {
  readonly reference: SecretReferenceV1
  readonly plaintext: string
}

const createBrokerRegistry = (ports: BrokerPorts): BrokerRegistry => {
  const issuedByInvocation = new WeakMap<BrokerInvocationContext, Map<string, IssuedSecret>>()
  const sensitiveByInvocation = new WeakMap<BrokerInvocationContext, SensitiveValueTracker>()
  const destroyedInvocations = new WeakSet<BrokerInvocationContext>()
  const abortCleanup = new WeakMap<BrokerInvocationContext, () => void>()

  const destroyInvocation = (context: BrokerInvocationContext): void => {
    const cleanup = abortCleanup.get(context)
    if (cleanup !== undefined) context.signal.removeEventListener('abort', cleanup)
    abortCleanup.delete(context)
    issuedByInvocation.delete(context)
    sensitiveByInvocation.delete(context)
    destroyedInvocations.add(context)
  }

  const invocationRecords = (context: BrokerInvocationContext): Map<string, IssuedSecret> => {
    if (destroyedInvocations.has(context))
      throw new BrokerCorePolicyError('Secret reference invocation has ended.')
    let records = issuedByInvocation.get(context)
    if (records === undefined) {
      records = new Map()
      issuedByInvocation.set(context, records)
      const cleanup = (): void => destroyInvocation(context)
      abortCleanup.set(context, cleanup)
      context.signal.addEventListener('abort', cleanup, { once: true })
      if (context.signal.aborted) destroyInvocation(context)
    }
    if (destroyedInvocations.has(context))
      throw new BrokerCorePolicyError('Secret reference invocation has ended.')
    return records
  }

  const issueSecret = (
    request: BrokerRequestFor<'secrets.get.v1'>,
    context: BrokerInvocationContext,
    plaintext: string
  ): SecretReferenceV1 => {
    const records = invocationRecords(context)
    let handleId: string
    do {
      handleId = `${SECRET_HANDLE_V1_PREFIX}${randomBytes(SECRET_HANDLE_V1_ENTROPY_BYTES).toString('base64url')}`
    } while (records.has(handleId))
    const reference = Object.freeze(
      SecretReferenceV1Schema.parse({
        reference_version: 1,
        kind: 'secret_handle',
        handle_id: handleId,
        issued_for_rpc_id: request.id,
        tenant_id: context.tenantId,
        installation_id: context.installationId,
        attempt_id: context.attemptId,
        permission_epoch: context.permissionSnapshot.permission_epoch,
      })
    )
    records.set(handleId, Object.freeze({ reference, plaintext }))
    let sensitive = sensitiveByInvocation.get(context)
    if (sensitive === undefined) {
      sensitive = new SensitiveValueTracker()
      sensitiveByInvocation.set(context, sensitive)
    }
    sensitive.add(Object.freeze([plaintext]))
    return reference
  }

  const assertResultContained = (
    request: BrokerRequestFor<CapabilityMethodV1>,
    context: BrokerInvocationContext,
    handled: BrokerHandlerResult
  ): void => {
    const sensitive = sensitiveByInvocation.get(context)
    if (sensitive === undefined) return
    try {
      if (sensitive.containsDecodedJson(handled.result))
        throw new BrokerIndeterminateExecutionError()
      if (request.method !== 'network.fetch.v1') return
      const networkResult = NetworkFetchV1ResultSchema.safeParse(handled.result)
      if (
        networkResult.success &&
        sensitive.containsBytes(Buffer.from(networkResult.data.body_base64, 'base64'))
      ) {
        throw new BrokerIndeterminateExecutionError()
      }
    } catch {
      // A capability side effect may already have occurred; never return or durably commit a value
      // when outbound containment cannot prove it is free of this invocation's issued plaintext.
      throw new BrokerIndeterminateExecutionError()
    }
  }

  const resolveBearerToken = (
    reference: SecretReferenceV1,
    context: BrokerInvocationContext
  ): (() => string) => {
    if (
      !secretReferenceV1MatchesContextShape(reference, {
        tenant_id: context.tenantId,
        installation_id: context.installationId,
        attempt_id: context.attemptId,
        permission_epoch: context.permissionSnapshot.permission_epoch,
      })
    )
      throw new BrokerCorePolicyError('Secret reference context does not match the invocation.')
    const record = issuedByInvocation.get(context)?.get(reference.handle_id)
    if (
      record === undefined ||
      Object.keys(reference).some(
        (key) =>
          reference[key as keyof SecretReferenceV1] !==
          record.reference[key as keyof SecretReferenceV1]
      )
    )
      throw new BrokerCorePolicyError('Secret reference was not issued for this invocation.')
    return () => {
      if (
        destroyedInvocations.has(context) ||
        issuedByInvocation.get(context)?.get(reference.handle_id) !== record
      )
        throw new BrokerCorePolicyError('Secret reference is no longer valid.')
      return record.plaintext
    }
  }

  const handlers: BrokerHandlers = {
    'runtime.log.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'storage.query.v1': async (request, context, assertFinalAuthorization, preparedPolicy) =>
      ordinary(
        await executeStorageQuery(
          request,
          context,
          { execution: ports.storage },
          assertFinalAuthorization,
          requiredStoragePolicy(preparedPolicy)
        )
      ),
    'storage.transaction.v1': async (request, context, assertFinalAuthorization, preparedPolicy) =>
      ordinary(
        await executeStorageTransaction(
          request,
          context,
          { execution: ports.storage },
          assertFinalAuthorization,
          requiredStoragePolicy(preparedPolicy)
        )
      ),
    'secrets.get.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      const secret = await ports.secrets.get({
        subject: brokerVerifiedSubject(context),
        key: request.params.key,
        signal: context.signal,
      })
      if (secret === null) throw new BrokerSecretMissingError('Secret does not exist.')
      const plaintext = validatedSecretValue(secret)
      await assertFinalAuthorization()
      await ports.sensitiveValues.register(Object.freeze([plaintext]))
      await assertFinalAuthorization()
      // The child-visible response stays strictly the opaque reference; the issued plaintext is
      // carried out-of-band in sensitiveValues so the runner arms its child-session redaction
      // fence (log scan, result-envelope scan, request/response containment) in the real
      // composition. validateHandlerResult enforces this carry for exactly this method.
      return {
        result: issueSecret(request, context, plaintext),
        sensitiveValues: Object.freeze([plaintext]),
      }
    },
    'network.fetch.v1': async (request, context, assertFinalAuthorization, preparedPolicy) => {
      if (preparedPolicy.kind !== 'network_policy')
        throw new BrokerCorePolicyError('Network policy was not prepared.')
      return ordinary(
        await executeNetworkFetch(
          request,
          context,
          { dns: ports.dns, network: ports.network },
          assertFinalAuthorization,
          preparedPolicy.revealBearerToken
        )
      )
    },
    'events.emit.v1': async (request, context, assertFinalAuthorization, preparedPolicy) => {
      if (
        preparedPolicy.kind !== 'event_namespace' ||
        !request.params.type.startsWith(`plugin.${context.pluginSlug}.`)
      )
        throw new BrokerCorePolicyError(
          'Emitted event type is outside the installed plugin namespace.'
        )
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'core.tasks.read.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params.input,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'core.tasks.command.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params.input,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'core.notifications.create.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params.input,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'core.entities.open_link.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params.input,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
    'core.ai.generate.v1': async (request, context, assertFinalAuthorization) => {
      await assertFinalAuthorization()
      return ordinary(
        await ports.core.execute({
          subject: brokerVerifiedSubject(context),
          method: request.method,
          input: request.params.input,
          idempotencyKey: canonicalInvocationIdempotencyKey(context),
          signal: context.signal,
        })
      )
    },
  }
  const registry: BrokerRegistry = {
    assertResultContained,
    prepare: (request, context) => {
      if (destroyedInvocations.has(context))
        throw new BrokerCorePolicyError('Secret reference invocation has ended.')
      return prepareRegisteredCapability(request, context, ports, resolveBearerToken)
    },
    execute: (request, context, assertFinalAuthorization, preparedPolicy) =>
      executeRegisteredCapability(
        handlers,
        request,
        context,
        assertFinalAuthorization,
        preparedPolicy
      ),
    destroyInvocation,
  }
  return Object.freeze(registry)
}

class BrokerAuthorizationError extends Error {
  readonly name = 'BrokerAuthorizationError'
}

const failureResponse = (
  request: CapabilityRpcRequestV1,
  code: PluginErrorCode,
  message: string,
  retryable = false
): CapabilityRpcResponse => ({
  v: 1,
  id: request.id,
  ok: false,
  error: { code, message, retryable },
})

const auditEvent = (
  context: BrokerInvocationContext,
  request: CapabilityRpcRequestV1,
  type: BrokerAuditEvent['type'],
  code?: BrokerAuditEvent['code']
): BrokerAuditEvent => ({
  type,
  tenantId: context.tenantId,
  installationId: context.installationId,
  pluginId: context.pluginId,
  actorId: context.actor.actor_id,
  permissionEpoch: context.permissionSnapshot.permission_epoch,
  dispatchId: context.dispatchId,
  attemptId: context.attemptId,
  requestId: request.id,
  method: request.method,
  ...(code === undefined ? {} : { code }),
})

const requiresAtomicIdempotency = (request: CapabilityRpcRequestV1): boolean =>
  request.method !== 'secrets.get.v1'

const safeFailureAudit = async (
  ports: BrokerPorts,
  context: BrokerInvocationContext,
  request: CapabilityRpcRequestV1,
  code: BrokerAuditEvent['code']
): Promise<void> => {
  try {
    await ports.audit.record(auditEvent(context, request, 'capability.failed', code))
  } catch {
    // The operation has already failed closed; never expose audit implementation errors or values.
  }
}

const validateHandlerResult = (
  request: CapabilityRpcRequestV1,
  handled: BrokerHandlerResult
): CapabilityRpcResponse | null => {
  if (
    !Array.isArray(handled.sensitiveValues) ||
    !handled.sensitiveValues.every((value) => typeof value === 'string')
  ) {
    return null
  }
  const candidate = { v: 1, id: request.id, ok: true, result: handled.result }
  const validated = validateCapabilityRpcResponseV1(request, candidate)
  if (!validated.success) return null
  if (request.method === 'secrets.get.v1') {
    // The child-visible response is schema-bound to the opaque reference; the issued plaintext
    // MUST additionally be carried in sensitiveValues so the runner arms its redaction fence.
    // An empty carry fails closed rather than releasing a secret with an unarmed fence.
    if (!validated.data.ok || handled.sensitiveValues.length === 0) return null
  } else if (handled.sensitiveValues.length !== 0) {
    return null
  }
  return validated.data
}

const terminalAuditMatches = (
  actual: unknown,
  required: BrokerAuditEvent,
  allowPriorAttempt: boolean
): boolean => {
  if (typeof actual !== 'object' || actual === null) return false
  const event = actual as Partial<BrokerAuditEvent>
  if (
    Object.keys(event).sort().join(',') !==
    [
      'actorId',
      'attemptId',
      'dispatchId',
      'installationId',
      'method',
      'permissionEpoch',
      'pluginId',
      'requestId',
      'tenantId',
      'type',
    ]
      .sort()
      .join(',')
  )
    return false
  return (
    event.type === 'capability.completed' &&
    event.tenantId === required.tenantId &&
    event.installationId === required.installationId &&
    event.pluginId === required.pluginId &&
    event.actorId === required.actorId &&
    event.dispatchId === required.dispatchId &&
    event.method === required.method &&
    event.code === undefined &&
    event.permissionEpoch === required.permissionEpoch &&
    (allowPriorAttempt
      ? UuidSchema.safeParse(event.attemptId).success &&
        RpcIdSchema.safeParse(event.requestId).success
      : event.attemptId === required.attemptId && event.requestId === required.requestId)
  )
}

interface ValidatedAtomicCompletion {
  readonly status: 'committed' | 'replayed'
  readonly result: BrokerHandlerResult
  readonly response: CapabilityRpcResponse
}

const copyExactDataRecord = (
  value: unknown,
  requiredKeys: readonly string[]
): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Atomic completion record is malformed.')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null)
    throw new TypeError('Atomic completion record is malformed.')
  const actualKeys = Reflect.ownKeys(value)
  if (
    actualKeys.some((key) => typeof key !== 'string') ||
    actualKeys.slice().sort().join(',') !== requiredKeys.slice().sort().join(',')
  )
    throw new TypeError('Atomic completion record is malformed.')

  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of requiredKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable)
      throw new TypeError('Atomic completion record is malformed.')
    Object.defineProperty(copy, key, {
      value: descriptor.value,
      configurable: false,
      enumerable: true,
      writable: false,
    })
  }
  return Object.freeze(copy)
}

const parseAtomicCompletion = (
  value: unknown,
  recordSha256: string,
  requiredTerminalAudit: BrokerAuditEvent,
  request: CapabilityRpcRequestV1
): ValidatedAtomicCompletion => {
  try {
    const candidate = copyExactDataRecord(value, [
      'recordSha256',
      'result',
      'status',
      'terminalAudit',
    ])
    if (
      (candidate.status !== 'committed' && candidate.status !== 'replayed') ||
      candidate.recordSha256 !== recordSha256
    )
      throw new TypeError('Atomic completion identity is malformed.')

    const resultRecord = copyExactDataRecord(candidate.result, ['result', 'sensitiveValues'])
    const terminalAuditRecord = copyExactDataRecord(candidate.terminalAudit, [
      'actorId',
      'attemptId',
      'dispatchId',
      'installationId',
      'method',
      'permissionEpoch',
      'pluginId',
      'requestId',
      'tenantId',
      'type',
    ])
    const result = structuredClone({
      result: resultRecord.result,
      sensitiveValues: resultRecord.sensitiveValues,
    }) as BrokerHandlerResult
    const terminalAudit = structuredClone(terminalAuditRecord) as unknown
    if (!Array.isArray(result.sensitiveValues))
      throw new TypeError('Atomic completion result is malformed.')
    if (
      !terminalAuditMatches(terminalAudit, requiredTerminalAudit, candidate.status === 'replayed')
    )
      throw new TypeError('Atomic terminal audit is malformed.')
    const response = validateHandlerResult(request, result)
    if (response === null) throw new TypeError('Atomic completion result is invalid.')
    return Object.freeze({ status: candidate.status, result, response })
  } catch {
    throw new BrokerIndeterminateExecutionError()
  }
}

interface CapabilityBrokerRouter {
  route(value: unknown, context: BrokerInvocationContext): Promise<BrokerRouteOutcome>
  /** Must be called by runner composition when an invocation reaches any terminal state. */
  destroyInvocation(context: BrokerInvocationContext): void
}

export const createCapabilityBrokerRouter = (ports: BrokerPorts): CapabilityBrokerRouter => {
  const registry = createBrokerRegistry(ports)

  return {
    destroyInvocation: (context) => {
      if (!isBrokerInvocationContext(context))
        throw new TypeError('A runner-owned invocation context is required.')
      registry.destroyInvocation(context)
    },
    route: async (value, context): Promise<BrokerRouteOutcome> => {
      let parsed: ReturnType<typeof CapabilityRpcRequestV1Schema.safeParse>
      try {
        parsed = CapabilityRpcRequestV1Schema.safeParse(value)
      } catch {
        return { accepted: false, response: null, sensitiveValues: [] }
      }
      if (!parsed.success || !isBrokerInvocationContext(context))
        return { accepted: false, response: null, sensitiveValues: [] }
      const request = parsed.data

      try {
        if (!(await ports.sensitiveValues.assertRequestSafe(request))) {
          // A containment rejection that leaves no trace is indistinguishable from a request that
          // never happened. The record is payload-free by construction: the request may carry the
          // very secret that triggered the rejection.
          await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
          return {
            accepted: true,
            response: failureResponse(
              request,
              'PLUGIN_SECURITY_VIOLATION',
              'Sensitive value containment rejected the request.'
            ),
            sensitiveValues: [],
          }
        }
      } catch {
        await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
        return {
          accepted: true,
          response: failureResponse(
            request,
            'PLUGIN_SECURITY_VIOLATION',
            'Sensitive value containment failed.'
          ),
          sensitiveValues: [],
        }
      }

      const authorityExpired = (): boolean => {
        if (context.signal.aborted) return true
        try {
          const now = ports.clock.now()
          return (
            !(now instanceof Date) ||
            !Number.isFinite(now.getTime()) ||
            now.getTime() >= Date.parse(context.deadlineAt)
          )
        } catch {
          return true
        }
      }

      let authorization
      try {
        authorization = await authorizeCapabilityRequest(request, context, ports.permissions)
      } catch {
        await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
        return {
          accepted: true,
          response: failureResponse(
            request,
            'PLUGIN_CAPABILITY_DENIED',
            'Capability authorization failed.'
          ),
          sensitiveValues: [],
        }
      }
      if (!authorization.allowed || authorityExpired()) {
        try {
          await ports.audit.record(
            auditEvent(context, request, 'capability.denied', 'PLUGIN_CAPABILITY_DENIED')
          )
        } catch {
          // Denial remains final even if its audit sink is unavailable.
        }
        return {
          accepted: true,
          response: failureResponse(request, 'PLUGIN_CAPABILITY_DENIED', 'Capability was denied.'),
          sensitiveValues: [],
        }
      }

      const assertFinalAuthorization = async (): Promise<void> => {
        if (authorityExpired()) throw new BrokerAuthorizationError('Invocation authority expired.')
        let decision
        try {
          decision = await authorizeCapabilityRequest(request, context, ports.permissions)
        } catch {
          throw new BrokerAuthorizationError('Final capability authorization failed.')
        }
        if (!decision.allowed || authorityExpired())
          throw new BrokerAuthorizationError('Final capability authorization was denied.')
      }

      let sideEffectReturned = false
      let terminalCompletionRecorded = false
      let atomicOperationState: 'available' | 'running' | 'closed' = 'closed'
      let atomicOperationEntered = false
      let atomicOperationInvocationViolated = false
      const assertAtomicOperationClean = (): void => {
        if (atomicOperationInvocationViolated) throw new BrokerIndeterminateExecutionError()
      }
      try {
        if (requiresAtomicIdempotency(request) && context.idempotencyKey === null) {
          await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
          assertAtomicOperationClean()
          return {
            accepted: true,
            response: failureResponse(
              request,
              'PLUGIN_IDEMPOTENCY_CONFLICT',
              'Canonical invocation idempotency is required.'
            ),
            sensitiveValues: [],
          }
        }
        await ports.audit.record(auditEvent(context, request, 'capability.authorized'))
        const preparedPolicy = await registry.prepare(request, context)
        const operation = async (): Promise<BrokerHandlerResult> => {
          if (requiresAtomicIdempotency(request)) {
            if (atomicOperationState !== 'available') {
              atomicOperationInvocationViolated = true
              throw new BrokerIndeterminateExecutionError()
            }
            atomicOperationState = 'running'
            atomicOperationEntered = true
          }
          const handled = await registry.execute(
            request,
            context,
            assertFinalAuthorization,
            preparedPolicy
          )
          registry.assertResultContained(request, context, handled)
          if (requiresAtomicIdempotency(request)) sideEffectReturned = true
          if (validateHandlerResult(request, handled) === null)
            throw new BrokerIndeterminateExecutionError()
          return handled
        }
        let handled: BrokerHandlerResult
        let atomicResponse: CapabilityRpcResponse | null = null
        if (requiresAtomicIdempotency(request)) {
          const record = buildBrokerIdempotencyRecord(
            context,
            request,
            preparedPolicy.authorityIdentity
          )
          const recordSha256 = sha256BrokerIdempotencyRecord(record)
          const requiredTerminalAudit = auditEvent(
            context,
            request,
            'capability.completed'
          ) as BrokerAuditEvent & { readonly type: 'capability.completed' }
          await assertFinalAuthorization()
          let atomicValue: unknown
          atomicOperationState = 'available'
          try {
            atomicValue = await ports.idempotency.executeAndCommit({
              key: sha256BrokerIdempotencyKey(record),
              record,
              recordSha256,
              signal: context.signal,
              operation,
              requiredTerminalAudit,
            })
          } finally {
            atomicOperationState = 'closed'
          }
          assertAtomicOperationClean()
          const atomic = parseAtomicCompletion(
            atomicValue,
            recordSha256,
            requiredTerminalAudit,
            request
          )
          registry.assertResultContained(request, context, atomic.result)
          if (
            (atomic.status === 'committed' && !atomicOperationEntered) ||
            (atomic.status === 'replayed' && atomicOperationEntered)
          ) {
            throw new BrokerIndeterminateExecutionError()
          }
          if (atomic.status === 'committed') sideEffectReturned = true
          await assertFinalAuthorization()
          assertAtomicOperationClean()
          handled = atomic.result
          atomicResponse = atomic.response
        } else {
          handled = await operation()
        }
        const response = atomicResponse ?? validateHandlerResult(request, handled)
        if (response === null) throw new BrokerIndeterminateExecutionError()
        registry.assertResultContained(request, context, handled)
        if (request.method === 'secrets.get.v1') {
          await assertFinalAuthorization()
          assertAtomicOperationClean()
          await ports.audit.record(auditEvent(context, request, 'capability.completed'))
          terminalCompletionRecorded = true
          assertAtomicOperationClean()
          await assertFinalAuthorization()
          assertAtomicOperationClean()
        }
        assertAtomicOperationClean()
        return { accepted: true, response, sensitiveValues: handled.sensitiveValues }
      } catch (error) {
        if (
          atomicOperationInvocationViolated ||
          error instanceof BrokerIndeterminateExecutionError ||
          sideEffectReturned ||
          terminalCompletionRecorded
        ) {
          throw new BrokerIndeterminateExecutionError()
        }
        if (error instanceof BrokerSecretMissingError) {
          await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
          assertAtomicOperationClean()
          return {
            accepted: true,
            response: failureResponse(request, 'PLUGIN_SECRET_MISSING', 'Secret is unavailable.'),
            sensitiveValues: [],
          }
        }
        // A duplicated request is a mundane conflict, not an attack, so it must not be reported as
        // a security violation. Strictly pre-side-effect: the guard above has already re-raised
        // every path that could have committed, and an entered operation is not a duplicate, so a
        // conflict claimed after entry keeps the unclassified fail-closed classification below.
        if (error instanceof BrokerIdempotencyConflictError && !atomicOperationEntered) {
          await safeFailureAudit(ports, context, request, 'PLUGIN_SECURITY_VIOLATION')
          assertAtomicOperationClean()
          return {
            accepted: true,
            response: failureResponse(
              request,
              'PLUGIN_IDEMPOTENCY_CONFLICT',
              'Idempotency key was reused for a different operation.'
            ),
            sensitiveValues: [],
          }
        }
        const denied = error instanceof BrokerAuthorizationError
        await safeFailureAudit(
          ports,
          context,
          request,
          denied ? 'PLUGIN_CAPABILITY_DENIED' : 'PLUGIN_SECURITY_VIOLATION'
        )
        assertAtomicOperationClean()
        const isPolicyFailure =
          error instanceof BrokerNetworkPolicyError ||
          error instanceof BrokerStoragePolicyError ||
          error instanceof BrokerCorePolicyError
        return {
          accepted: true,
          response: failureResponse(
            request,
            denied ? 'PLUGIN_CAPABILITY_DENIED' : 'PLUGIN_SECURITY_VIOLATION',
            denied
              ? 'Capability authorization failed.'
              : isPolicyFailure
                ? 'Capability policy rejected the operation.'
                : 'Capability execution failed.'
          ),
          sensitiveValues: [],
        }
      }
    },
  }
}
