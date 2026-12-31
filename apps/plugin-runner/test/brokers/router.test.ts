import { describe, expect, it } from 'vitest'

import { MAX_INLINE_PAYLOAD_BYTES } from '@sara/plugin-contracts'

import {
  BrokerIdempotencyConflictError,
  BrokerIndeterminateExecutionError,
  buildBrokerIdempotencyRecord,
  createBrokerInvocationContext,
  sha256BrokerIdempotencyKey,
  sha256BrokerIdempotencyRecord,
  type BrokerIdempotencyRecord,
  type BrokerInvocationContext,
  type BrokerPorts,
} from '../../src/brokers/types'
import { createCapabilityBrokerRouter } from '../../src/brokers/router'
import { IDS, contextInput, createPorts, request } from './helpers'

const createContext = (...args: Parameters<typeof contextInput>) =>
  createBrokerInvocationContext(contextInput(...args))

const expectDenied = (
  outcome: Awaited<ReturnType<ReturnType<typeof createCapabilityBrokerRouter>['route']>>
) => {
  expect(outcome.accepted).toBe(true)
  if (!outcome.accepted) throw new Error('Expected a broker response.')
  expect(outcome.response).toMatchObject({
    ok: false,
    error: { code: 'PLUGIN_CAPABILITY_DENIED' },
  })
}

/**
 * A containment rejection that leaves no broker audit record is indistinguishable from a request
 * that never happened, so both containment exits must record `capability.failed` — and the record
 * must stay payload-free, because the rejected request may itself carry the secret.
 */
const expectContainmentRejectionAudited = async (
  assertRequestSafe: BrokerPorts['sensitiveValues']['assertRequestSafe']
) => {
  const context = createContext()
  const rejected = request('core.tasks.read.v1', {
    input: { task_id: 'task_1', note: 'exact-secret-value' },
  })
  const { ports, state } = createPorts(context, {
    sensitiveValues: { assertRequestSafe, register: async () => undefined },
  })

  await expect(createCapabilityBrokerRouter(ports).route(rejected, context)).resolves.toMatchObject(
    {
      accepted: true,
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    }
  )
  expect(state.auditEvents).toHaveLength(1)
  const event = state.auditEvents[0]
  if (event === undefined) throw new Error('Expected a recorded audit event.')
  expect(event).toMatchObject({
    type: 'capability.failed',
    code: 'PLUGIN_SECURITY_VIOLATION',
    tenantId: context.tenantId,
    installationId: context.installationId,
    pluginId: context.pluginId,
    actorId: context.actor.actor_id,
    permissionEpoch: context.permissionSnapshot.permission_epoch,
    dispatchId: context.dispatchId,
    attemptId: context.attemptId,
    requestId: rejected.id,
    method: rejected.method,
  })
  // The record is restricted to exactly this identity field set: no params, no request body.
  expect(Object.keys(event).sort()).toEqual(
    [
      'actorId',
      'attemptId',
      'code',
      'dispatchId',
      'installationId',
      'method',
      'permissionEpoch',
      'pluginId',
      'requestId',
      'tenantId',
      'type',
    ].sort()
  )
  expect(JSON.stringify(event)).not.toContain('exact-secret-value')
  expect(JSON.stringify(event)).not.toContain('task_1')
  expect(state.authorizationCalls).toBe(0)
  expect(state.coreCalls).toHaveLength(0)

  // The audit sink is best-effort: an unavailable sink must not turn a clean rejection into a
  // thrown invocation, which is what the other violation paths already rely on.
  const unavailableSink = createPorts(context, {
    sensitiveValues: { assertRequestSafe, register: async () => undefined },
    audit: {
      record: async () => {
        throw new Error('audit sink unavailable')
      },
    },
  })
  await expect(
    createCapabilityBrokerRouter(unavailableSink.ports).route(rejected, context)
  ).resolves.toMatchObject({
    accepted: true,
    response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
  })
}

/**
 * An atomic adapter that honours the port contract: a stable key re-presented with a different
 * canonical record digest rejects with the recognizable conflict BEFORE `operation` is invoked, so
 * the duplicate can never have committed a side effect. Everything else delegates unchanged.
 */
const conflictingAtomicPorts = (
  base: ReturnType<typeof createPorts>
): { readonly ports: BrokerPorts; readonly keys: string[] } => {
  const digests = new Map<string, string>()
  const keys: string[] = []
  return {
    keys,
    ports: {
      ...base.ports,
      idempotency: {
        executeAndCommit: async (input) => {
          keys.push(input.key)
          const committed = digests.get(input.key)
          if (committed !== undefined && committed !== input.recordSha256) {
            throw new BrokerIdempotencyConflictError()
          }
          digests.set(input.key, input.recordSha256)
          return base.ports.idempotency.executeAndCommit(input)
        },
      },
    },
  }
}

describe('capability broker router', () => {
  it('rejects unknown versions, methods, malformed params, cycles, and forged contexts before ports', async () => {
    const context = createContext()
    const { ports, state } = createPorts(context)
    const router = createCapabilityBrokerRouter(ports)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle

    for (const candidate of [
      { ...request('storage.query.v1', { sql: 'select 1' }), v: 2 },
      { ...request('storage.query.v1', { sql: 'select 1' }), method: 'storage.execute.v1' },
      request('storage.query.v1', { sql: 'select 1', schema: 'public' }),
      cycle,
    ]) {
      await expect(router.route(candidate, context)).resolves.toEqual({
        accepted: false,
        response: null,
        sensitiveValues: [],
      })
    }

    const forged = { ...context } as BrokerInvocationContext
    await expect(
      router.route(request('storage.query.v1', { sql: 'select 1' }), forged)
    ).resolves.toEqual({ accepted: false, response: null, sensitiveValues: [] })
    expect(state).toMatchObject({
      authorizationCalls: 0,
      storageScopeCalls: 0,
      storageQueryCalls: 0,
      auditEvents: [],
    })
  })

  it('fails closed for undeclared, ungranted, revoked, stale, denied, and wrong-subject authority', async () => {
    const query = request('storage.query.v1', { sql: 'select 1' })
    for (const context of [
      createContext({ declared: [], effective: ['storage.query'] }),
      createContext({ declared: ['storage.query'], effective: [] }),
    ]) {
      const { ports, state } = createPorts(context)
      expectDenied(await createCapabilityBrokerRouter(ports).route(query, context))
      expect(state.authorizationCalls).toBe(0)
      expect(state.storageScopeCalls).toBe(0)
    }

    const context = createContext()
    const variants = [
      { decision: 'deny' as const },
      { revoked: true },
      { permissionEpoch: context.permissionSnapshot.permission_epoch + 1 },
      { tenantId: '00000000-0000-4000-8000-000000000099' },
      { installationId: '00000000-0000-4000-8000-000000000099' },
      { pluginId: '00000000-0000-4000-8000-000000000099' },
      { actor: { ...context.actor, actor_id: null } },
      { actor: { ...context.actor, actor_type: 'system' as const } },
      { actor: { ...context.actor, scopes: ['core.tasks.read'] } },
      { declared: false },
      { granted: false },
    ]
    for (const variant of variants) {
      const defaults = createPorts(context)
      const permissions: BrokerPorts['permissions'] = {
        reauthorize: async ({ permission }) => ({
          decision: 'allow',
          tenantId: context.tenantId,
          installationId: context.installationId,
          pluginId: context.pluginId,
          actor: context.actor,
          permissionEpoch: context.permissionSnapshot.permission_epoch,
          permission,
          declared: true,
          granted: true,
          revoked: false,
          ...variant,
        }),
      }
      expectDenied(
        await createCapabilityBrokerRouter({ ...defaults.ports, permissions }).route(query, context)
      )
      expect(defaults.state.storageScopeCalls).toBe(0)
    }
  })

  it('checks aborts, deadlines, and clock failures before authorization and again at execution', async () => {
    const controller = new AbortController()
    controller.abort()
    for (const [context, clock] of [
      [createContext({ signal: controller.signal }), undefined],
      [createContext({ deadlineAt: '2026-08-14T09:59:59.000Z' }), undefined],
      [createContext(), { now: () => new Date(Number.NaN) }],
      [
        createContext(),
        {
          now: () => {
            throw new Error('clock unavailable')
          },
        },
      ],
    ] as const) {
      const base = createPorts(context, clock === undefined ? {} : { clock })
      const outcome = await createCapabilityBrokerRouter(base.ports).route(
        request('core.tasks.read.v1', { input: { task_id: 'task_1' } }),
        context
      )
      expectDenied(outcome)
      expect(base.state.coreCalls).toHaveLength(0)
    }
  })

  it('reauthorizes after authorized-audit and idempotency delays immediately before Core execution', async () => {
    const context = createContext()
    let revoked = false
    const base = createPorts(context)
    const permissionResult = (permission: string) => ({
      decision: revoked ? ('deny' as const) : ('allow' as const),
      tenantId: context.tenantId,
      installationId: context.installationId,
      pluginId: context.pluginId,
      actor: context.actor,
      permissionEpoch: context.permissionSnapshot.permission_epoch,
      permission,
      declared: true,
      granted: true,
      revoked,
    })

    const auditRace: BrokerPorts = {
      ...base.ports,
      permissions: { reauthorize: async ({ permission }) => permissionResult(permission) },
      audit: {
        record: async (event) => {
          base.state.auditEvents.push(event)
          if (event.type === 'capability.authorized') revoked = true
        },
      },
    }
    expectDenied(
      await createCapabilityBrokerRouter(auditRace).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }),
        context
      )
    )
    expect(base.state.coreCalls).toHaveLength(0)

    revoked = false
    const delayed = createPorts(context)
    const idempotencyRace: BrokerPorts = {
      ...delayed.ports,
      permissions: { reauthorize: async ({ permission }) => permissionResult(permission) },
      idempotency: {
        executeAndCommit: async (input) => {
          revoked = true
          const result = await input.operation()
          return {
            status: 'committed',
            recordSha256: input.recordSha256,
            result,
            terminalAudit: input.requiredTerminalAudit,
          }
        },
      },
    }
    expectDenied(
      await createCapabilityBrokerRouter(idempotencyRace).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }),
        context
      )
    )
    expect(delayed.state.coreCalls).toHaveLength(0)

    for (const stage of ['audit', 'idempotency'] as const) {
      const controller = new AbortController()
      const abortedContext = createContext({ signal: controller.signal })
      const aborted = createPorts(abortedContext)
      const abortingPorts: BrokerPorts = {
        ...aborted.ports,
        ...(stage === 'audit'
          ? {
              audit: {
                record: async (event) => {
                  aborted.state.auditEvents.push(event)
                  if (event.type === 'capability.authorized') controller.abort()
                },
              },
            }
          : {
              idempotency: {
                executeAndCommit: async (input) => {
                  controller.abort()
                  const result = await input.operation()
                  return {
                    status: 'committed' as const,
                    recordSha256: input.recordSha256,
                    result,
                    terminalAudit: input.requiredTerminalAudit,
                  }
                },
              },
            }),
      }
      expectDenied(
        await createCapabilityBrokerRouter(abortingPorts).route(
          request('core.tasks.command.v1', { input: { command: 'complete' } }),
          abortedContext
        )
      )
      expect(aborted.state.coreCalls).toHaveLength(0)
    }
  })

  it('registers secrets before release and blocks cross-call exfiltration in keys and decoded values', async () => {
    const context = createContext()
    const { ports, state } = createPorts(context)
    const router = createCapabilityBrokerRouter(ports)
    const secretOutcome = await router.route(
      request('secrets.get.v1', { key: 'API_TOKEN' }),
      context
    )
    expect(secretOutcome).toMatchObject({
      accepted: true,
      response: {
        ok: true,
        result: {
          reference_version: 1,
          kind: 'secret_handle',
          issued_for_rpc_id: 'rpc_secrets_get_v1',
          attempt_id: context.attemptId,
        },
      },
      // The issued plaintext arms the runner's redaction fence; the child-visible response
      // above stays strictly the opaque reference.
      sensitiveValues: ['exact-secret-value'],
    })
    if (!secretOutcome.accepted) throw new Error('Secret issuance failed.')
    expect(JSON.stringify(secretOutcome.response)).not.toContain('exact-secret-value')
    expect(state.registeredSensitiveValues).toEqual(['exact-secret-value'])
    expect(JSON.stringify(state.auditEvents)).not.toContain('exact-secret-value')
    expect(JSON.stringify(state.auditEvents)).not.toContain('API_TOKEN')

    const escaped = JSON.parse('{"input":{"message":"exact-secret-\\u0076alue"}}') as unknown
    const exfiltrationAttempts = [
      request('runtime.log.v1', { level: 'info', message: 'raw exact-secret-value' }),
      request('core.tasks.command.v1', escaped),
      request('core.tasks.read.v1', { input: { 'exact-secret-value': true } }),
      request('storage.query.v1', {
        sql: 'select $1',
        parameters: ['exact-secret-value'],
      }),
      request('network.fetch.v1', {
        url: 'https://example.test/exact-secret-value',
        headers: { 'x-safe': 'exact-secret-value' },
      }),
    ]
    for (const candidate of exfiltrationAttempts) {
      const outcome = await router.route(candidate, context)
      expect(outcome).toMatchObject({
        accepted: true,
        response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
      })
    }
    expect(state.coreCalls).toHaveLength(0)
    expect(state.storageQueryCalls).toBe(0)
    expect(state.dnsCalls).toHaveLength(0)
    expect(state.idempotencyCalls).toBe(0)
    expect(state.auditEvents.map(({ type }) => type)).toEqual([
      'capability.authorized',
      'capability.completed',
      ...exfiltrationAttempts.map(() => 'capability.failed' as const),
    ])
    // Every containment rejection is auditable, and none of the records carries the request.
    expect(JSON.stringify(state.auditEvents)).not.toContain('exact-secret-value')
    expect(JSON.stringify(state.auditEvents)).not.toContain('API_TOKEN')

    const registrationFailure = createPorts(context, {
      sensitiveValues: {
        assertRequestSafe: async () => true,
        register: async () => {
          throw new Error('tracker unavailable')
        },
      },
    })
    const failed = await createCapabilityBrokerRouter(registrationFailure.ports).route(
      request('secrets.get.v1', { key: 'API_TOKEN' }),
      context
    )
    expect(failed).toMatchObject({ response: { ok: false } })
    expect(JSON.stringify(failed)).not.toContain('exact-secret-value')

    let releaseRegistration: (() => void) | undefined
    let routeSettled = false
    const registrationGate = new Promise<void>((resolve) => {
      releaseRegistration = resolve
    })
    const gated = createPorts(context, {
      sensitiveValues: {
        assertRequestSafe: async () => true,
        register: async () => registrationGate,
      },
    })
    const pendingRoute = createCapabilityBrokerRouter(gated.ports)
      .route(request('secrets.get.v1', { key: 'API_TOKEN' }), context)
      .then((value) => {
        routeSettled = true
        return value
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(routeSettled).toBe(false)
    releaseRegistration?.()
    await expect(pendingRoute).resolves.toMatchObject({ response: { ok: true } })

    const scannerFailure = createPorts(context, {
      sensitiveValues: {
        assertRequestSafe: async () => {
          throw new Error('scanner unavailable')
        },
        register: async () => undefined,
      },
    })
    await expect(
      createCapabilityBrokerRouter(scannerFailure.ports).route(
        request('core.tasks.read.v1', { input: { task_id: 'task_1' } }),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(scannerFailure.state.authorizationCalls).toBe(0)
    expect(scannerFailure.state.auditEvents.map(({ type }) => type)).toEqual(['capability.failed'])
    expect(scannerFailure.state.coreCalls).toHaveLength(0)
  })

  it('audits a sensitive-value containment rejection without recording the request', async () => {
    await expectContainmentRejectionAudited(async () => false)
  })

  it('audits a sensitive-value containment failure without recording the request', async () => {
    await expectContainmentRejectionAudited(async () => {
      throw new Error('scanner unavailable')
    })
  })

  it('atomically commits result and terminal audit, then replays across attempt and RPC IDs', async () => {
    const firstContext = createContext()
    const secondContext = createContext({ attemptId: IDS.secondAttempt })
    const base = createPorts(firstContext)
    const router = createCapabilityBrokerRouter({
      ...base.ports,
      audit: {
        record: async (event) => {
          if (event.type === 'capability.completed')
            throw new Error('separate completion unavailable')
          base.state.auditEvents.push(event)
        },
      },
    })
    const first = request(
      'core.tasks.command.v1',
      { input: { command: 'complete', task_id: 'task_1' } },
      'rpc_first_attempt'
    )
    const retry = { ...first, id: 'rpc_second_attempt' }

    await expect(router.route(first, firstContext)).resolves.toMatchObject({
      response: { ok: true, result: { ok: true } },
    })
    await expect(router.route(retry, secondContext)).resolves.toMatchObject({
      response: { id: 'rpc_second_attempt', ok: true, result: { ok: true } },
    })
    expect(base.state.coreCalls).toHaveLength(1)
    expect(base.state.idempotencyCalls).toBe(2)
    expect(base.state.idempotencyInputs[0]?.key).toBe(base.state.idempotencyInputs[1]?.key)
    expect(base.state.idempotencyInputs[0]?.recordSha256).toBe(
      base.state.idempotencyInputs[1]?.recordSha256
    )
    expect(base.state.auditEvents.map(({ type }) => type)).toEqual([
      'capability.authorized',
      'capability.authorized',
    ])
    expect(base.state.idempotencyInputs[0]?.requiredTerminalAudit.type).toBe('capability.completed')
  })

  it('replays a tagged operation across attempt retries by tag, independent of rpc id', async () => {
    const firstContext = createContext()
    const retryContext = createContext({ attemptId: IDS.secondAttempt })
    const base = createPorts(firstContext)
    const router = createCapabilityBrokerRouter(base.ports)
    const committed = {
      ...request(
        'core.tasks.command.v1',
        { input: { command: 'complete', task_id: 'task_1' } },
        'rpc_tagged_first_attempt'
      ),
      operation_sequence: 2,
    }

    await expect(router.route(committed, firstContext)).resolves.toMatchObject({
      response: { ok: true, result: { ok: true } },
    })

    // The retry legitimately changes BOTH the attempt id and the rpc id; the child-stable tag is
    // what survives. Same tag + same logical operation replays the stored result, no new effect.
    const retry = { ...committed, id: 'rpc_tagged_retry_attempt' }
    await expect(router.route(retry, retryContext)).resolves.toMatchObject({
      response: { id: 'rpc_tagged_retry_attempt', ok: true, result: { ok: true } },
    })
    expect(base.state.coreCalls).toHaveLength(1)
    expect(base.state.idempotencyCalls).toBe(2)
    expect(base.state.idempotencyInputs[0]?.key).toBe(base.state.idempotencyInputs[1]?.key)
    expect(base.state.idempotencyInputs[0]?.recordSha256).toBe(
      base.state.idempotencyInputs[1]?.recordSha256
    )
    expect(base.state.idempotencyInputs[0]?.record.operation_sequence).toBe(2)

    // A reissue under a DIFFERENT tag is a distinct operation, not a replay of the committed one.
    const diverged = { ...committed, id: 'rpc_tagged_diverged', operation_sequence: 3 }
    await expect(router.route(diverged, retryContext)).resolves.toMatchObject({
      response: { ok: true },
    })
    expect(base.state.coreCalls).toHaveLength(2)
    expect(base.state.idempotencyInputs[2]?.key).not.toBe(base.state.idempotencyInputs[0]?.key)
  })

  it.each(['sequential', 'concurrent'] as const)(
    'rejects a swallowed %s second operation invocation without a second side effect',
    async (mode) => {
      const context = createContext()
      let duplicateError: unknown
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        idempotency: {
          executeAndCommit: async (input) => {
            let result
            if (mode === 'sequential') {
              result = await input.operation()
              try {
                await input.operation()
              } catch (error) {
                duplicateError = error
              }
            } else {
              const [first, second] = await Promise.allSettled([
                input.operation(),
                input.operation(),
              ])
              if (first.status === 'rejected') throw first.reason
              result = first.value
              if (second.status === 'rejected') duplicateError = second.reason
            }
            return {
              status: 'committed',
              recordSha256: input.recordSha256,
              result,
              terminalAudit: input.requiredTerminalAudit,
            }
          },
        },
      }

      await expect(
        createCapabilityBrokerRouter(ports).route(
          request(
            'core.tasks.command.v1',
            { input: { command: 'complete' } },
            `rpc_duplicate_${mode}`
          ),
          context
        )
      ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
      expect(duplicateError).toBeInstanceOf(BrokerIndeterminateExecutionError)
      expect(base.state.coreCalls).toHaveLength(1)
      expect(base.state.auditEvents.map(({ type }) => type)).not.toContain('capability.failed')
    }
  )

  it('closes and taints a retained operation invoked after replay settles', async () => {
    const context = createContext()
    const base = createPorts(context)
    let authorizationCalls = 0
    let retainedError: unknown
    let retainedOperation:
      | Parameters<BrokerPorts['idempotency']['executeAndCommit']>[0]['operation']
      | undefined
    const ports: BrokerPorts = {
      ...base.ports,
      permissions: {
        reauthorize: async (input) => {
          authorizationCalls += 1
          if (authorizationCalls === 3) {
            if (retainedOperation === undefined)
              throw new Error('Operation callback was not captured.')
            try {
              await retainedOperation()
            } catch (error) {
              retainedError = error
            }
          }
          return base.ports.permissions.reauthorize(input)
        },
      },
      idempotency: {
        executeAndCommit: async (input) => {
          retainedOperation = input.operation
          return {
            status: 'replayed',
            recordSha256: input.recordSha256,
            result: { result: { ok: true }, sensitiveValues: [] },
            terminalAudit: {
              ...input.requiredTerminalAudit,
              attemptId: IDS.secondAttempt,
              requestId: 'rpc_prior_replay_12345678',
            },
          }
        },
      },
    }

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request(
          'core.tasks.command.v1',
          { input: { command: 'complete' } },
          'rpc_retained_replay_12345678'
        ),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(retainedError).toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(0)
    if (retainedOperation === undefined) throw new Error('Operation callback was not captured.')
    await expect(retainedOperation()).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(0)
  })

  it('closes and taints a retained operation invoked after the atomic adapter rejects', async () => {
    const context = createContext()
    const base = createPorts(context)
    let retainedError: unknown
    let retainedOperation:
      | Parameters<BrokerPorts['idempotency']['executeAndCommit']>[0]['operation']
      | undefined
    const ports: BrokerPorts = {
      ...base.ports,
      audit: {
        record: async (event) => {
          await base.ports.audit.record(event)
          if (event.type === 'capability.failed') {
            if (retainedOperation === undefined)
              throw new Error('Operation callback was not captured.')
            try {
              await retainedOperation()
            } catch (error) {
              retainedError = error
            }
          }
        },
      },
      idempotency: {
        executeAndCommit: async (input) => {
          retainedOperation = input.operation
          throw new Error('atomic adapter rejected before operation')
        },
      },
    }

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request(
          'core.tasks.command.v1',
          { input: { command: 'complete' } },
          'rpc_retained_rejection_1234'
        ),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(retainedError).toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(0)
    if (retainedOperation === undefined) throw new Error('Operation callback was not captured.')
    await expect(retainedOperation()).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(0)
  })

  it('taints the route when a late duplicate is swallowed during final reauthorization', async () => {
    const context = createContext()
    const base = createPorts(context)
    let authorizationCalls = 0
    let duplicateError: unknown
    let retainedOperation:
      | Parameters<BrokerPorts['idempotency']['executeAndCommit']>[0]['operation']
      | undefined
    const ports: BrokerPorts = {
      ...base.ports,
      permissions: {
        reauthorize: async (input) => {
          authorizationCalls += 1
          if (authorizationCalls === 4) {
            if (retainedOperation === undefined)
              throw new Error('Operation callback was not captured.')
            try {
              await retainedOperation()
            } catch (error) {
              duplicateError = error
            }
          }
          return base.ports.permissions.reauthorize(input)
        },
      },
      idempotency: {
        executeAndCommit: async (input) => {
          retainedOperation = input.operation
          const result = await input.operation()
          return {
            status: 'committed',
            recordSha256: input.recordSha256,
            result,
            terminalAudit: input.requiredTerminalAudit,
          }
        },
      },
    }

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request(
          'core.tasks.command.v1',
          { input: { command: 'complete' } },
          'rpc_late_duplicate_12345678'
        ),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(duplicateError).toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(1)
    expect(base.state.auditEvents.map(({ type }) => type)).not.toContain('capability.failed')
  })

  it.each(['permissionEpoch', 'attemptId', 'requestId', 'recordSha256'] as const)(
    'rejects replay evidence with a malformed %s as indeterminate',
    async (field) => {
      const context = createContext()
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        idempotency: {
          executeAndCommit: async (input) => ({
            status: 'replayed',
            recordSha256: field === 'recordSha256' ? 'd'.repeat(64) : input.recordSha256,
            result: { result: { ok: true }, sensitiveValues: [] },
            terminalAudit: {
              ...input.requiredTerminalAudit,
              ...(field === 'permissionEpoch' ? { permissionEpoch: -1 } : {}),
              ...(field === 'attemptId' ? { attemptId: 'malformed' } : {}),
              ...(field === 'requestId' ? { requestId: 'malformed' } : {}),
            },
          }),
        },
      }

      await expect(
        createCapabilityBrokerRouter(ports).route(
          request(
            'core.tasks.command.v1',
            { input: { command: 'complete' } },
            `rpc_replay_${field}`
          ),
          context
        )
      ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
      expect(base.state.coreCalls).toHaveLength(0)
      expect(base.state.auditEvents.map(({ type }) => type)).not.toContain('capability.failed')
    }
  )

  // Decided 2026-08-16T03:15Z (PLAT-204 finding F-1), supersedes the former rule "one
  // stable invocation key per method, conflict on any changed logical operation": request-scoped
  // identity is admitted into the replay-stable key via the child-stable operation tag. Restated
  // with equal or greater strictness — tag-less callers keep the old one-operation-per-method
  // semantics, same tag + changed operation still conflicts, different tags are independent.
  it('keeps one stable key per method for tag-less callers and conflicts on changed operation', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(base.ports)
    const first = request(
      'core.tasks.command.v1',
      { input: { command: 'complete' } },
      'rpc_same_001'
    )
    const changed = request(
      'core.tasks.command.v1',
      { input: { command: 'reopen' } },
      'rpc_same_002'
    )

    await expect(router.route(first, context)).resolves.toMatchObject({ response: { ok: true } })
    await expect(router.route(changed, context)).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(base.state.coreCalls).toHaveLength(1)
    const [firstInput, changedInput] = base.state.idempotencyInputs
    expect(firstInput?.key).toBe(changedInput?.key)
    expect(firstInput?.recordSha256).not.toBe(changedInput?.recordSha256)

    const missingContext = createContext({ idempotencyKey: null })
    const missing = createPorts(missingContext)
    await expect(
      createCapabilityBrokerRouter(missing.ports).route(first, missingContext)
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_IDEMPOTENCY_CONFLICT' } },
    })
    expect(missing.state.coreCalls).toHaveLength(0)
    expect(missing.state.idempotencyCalls).toBe(0)
  })

  it('conflicts on a changed operation under the same tag and separates operations by tag', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(base.ports)
    const tagged = (command: string, id: string, operationSequence: number) => ({
      ...request('core.tasks.command.v1', { input: { command } }, id),
      operation_sequence: operationSequence,
    })

    // Tag 1 commits; a DIFFERENT operation under the SAME tag conflicts exactly as tag-less does.
    await expect(
      router.route(tagged('complete', 'rpc_tagged_001', 1), context)
    ).resolves.toMatchObject({ response: { ok: true } })
    await expect(
      router.route(tagged('reopen', 'rpc_tagged_002', 1), context)
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(base.state.coreCalls).toHaveLength(1)
    const [committedInput, conflictedInput] = base.state.idempotencyInputs
    expect(committedInput?.key).toBe(conflictedInput?.key)
    expect(committedInput?.recordSha256).not.toBe(conflictedInput?.recordSha256)

    // A different tag under the same method is an independent operation: new key, own commit.
    await expect(
      router.route(tagged('reopen', 'rpc_tagged_003', 2), context)
    ).resolves.toMatchObject({ response: { ok: true } })
    expect(base.state.coreCalls).toHaveLength(2)
    const [tagOne, , tagTwo] = base.state.idempotencyInputs
    expect(tagTwo?.key).not.toBe(tagOne?.key)
    expect(tagTwo?.recordSha256).not.toBe(tagOne?.recordSha256)

    // Identical re-call under the same tag replays the stored result without another side effect.
    await expect(
      router.route(tagged('complete', 'rpc_tagged_004', 1), context)
    ).resolves.toMatchObject({ response: { ok: true, result: { ok: true } } })
    expect(base.state.coreCalls).toHaveLength(2)
    expect(base.state.idempotencyCalls).toBe(4)

    // A tag-less call keeps the pre-tag key: it conflicts with neither tagged operation, but a
    // second tag-less operation for the same method still collides with the first tag-less one.
    const tagLess = request(
      'core.tasks.command.v1',
      { input: { command: 'audit' } },
      'rpc_tagless_001'
    )
    await expect(router.route(tagLess, context)).resolves.toMatchObject({
      response: { ok: true },
    })
    expect(base.state.coreCalls).toHaveLength(3)
    expect(base.state.idempotencyCalls).toBe(5)
    // Inputs 0-4: tag-1 commit, tag-1 conflict, tag-2 commit, tag-1 replay, tag-less commit.
    const tagLessKey = base.state.idempotencyInputs[4]?.key
    expect(tagLessKey).not.toBe(tagOne?.key)
    expect(tagLessKey).not.toBe(tagTwo?.key)
    await expect(
      router.route(
        request('core.tasks.command.v1', { input: { command: 'other' } }, 'rpc_tagless_002'),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(base.state.coreCalls).toHaveLength(3)
    expect(base.state.idempotencyCalls).toBe(6)
  })

  it('reports a duplicated request as an idempotency conflict, not as a security violation', async () => {
    const context = createContext()
    const base = createPorts(context)
    const atomic = conflictingAtomicPorts(base)
    const router = createCapabilityBrokerRouter(atomic.ports)
    const committed = request(
      'core.tasks.command.v1',
      { input: { command: 'complete' } },
      'rpc_conflict_taxonomy_001'
    )
    const duplicate = request(
      'core.tasks.command.v1',
      { input: { command: 'reopen' } },
      'rpc_conflict_taxonomy_002'
    )

    await expect(router.route(committed, context)).resolves.toMatchObject({
      response: { ok: true },
    })
    const outcome = await router.route(duplicate, context)
    expect(outcome.accepted).toBe(true)
    if (!outcome.accepted) throw new Error('Expected a broker response.')
    expect(outcome.response).toMatchObject({ ok: false })
    if (outcome.response.ok) throw new Error('Expected a failure response.')
    // The stable key is shared, so this is the duplicate the port rejects as a conflict.
    expect(atomic.keys).toHaveLength(2)
    expect(atomic.keys[0]).toBe(atomic.keys[1])
    expect(outcome.response.error.code).toBe('PLUGIN_IDEMPOTENCY_CONFLICT')
    expect(outcome.response.error.code).not.toBe('PLUGIN_SECURITY_VIOLATION')
  })

  it('commits no side effect for the conflicting duplicate request', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(conflictingAtomicPorts(base).ports)

    await expect(
      router.route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_no_effect_001'),
        context
      )
    ).resolves.toMatchObject({ response: { ok: true } })
    expect(base.state.coreCalls).toHaveLength(1)

    await expect(
      router.route(
        request('core.tasks.command.v1', { input: { command: 'reopen' } }, 'rpc_no_effect_002'),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_IDEMPOTENCY_CONFLICT' } },
    })
    // The adapter rejected the duplicate before running the operation: no second side effect.
    expect(base.state.idempotencyCalls).toBe(1)
    expect(base.state.coreCalls).toHaveLength(1)
    expect(base.state.auditEvents.map(({ type }) => type)).toEqual([
      'capability.authorized',
      'capability.authorized',
      'capability.failed',
    ])
  })

  /**
   * KNOWN, ACCEPTED GAP — NOT AN OVERSIGHT. Recorded as TD-040 in
   * `docs/technical-debt-register.md`.
   *
   * The fix corrects the RESPONSE taxonomy (what the plugin author sees) and deliberately does not
   * correct the AUDIT taxonomy. `BrokerAuditEvent['code']` (`apps/plugin-runner/src/brokers/types.ts`)
   * admits only `'PLUGIN_CAPABILITY_DENIED' | 'PLUGIN_SECURITY_VIOLATION'`, so it cannot express
   * `PLUGIN_IDEMPOTENCY_CONFLICT` at all; widening it is a plugin-platform trust-root change
   * (PLG-001..008), not a local edit. The identical divergence already exists on the
   * missing-idempotency-key branch of this same router (the `context.idempotencyKey === null` exit,
   * which likewise responds `PLUGIN_IDEMPOTENCY_CONFLICT` and audits `PLUGIN_SECURITY_VIOLATION`),
   * so the new branch follows precedent rather than inventing an inconsistency.
   *
   * The trigger for revisiting is a CONDITION, not a date: the first production implementation of
   * `BrokerIdempotencyPort`, or the first real `AuditPort`. Today every implementation of the broker
   * audit port in this repository is a test fake, so nothing consumes the diluted class.
   *
   * This test is here so the gap cannot close by drift. Anyone who widens the audit union has to
   * DELETE an assertion that says the current behaviour is intentional — forcing the decision to be
   * made and recorded, instead of the taxonomy changing as a side effect of something else.
   */
  it('pins the accepted divergence: a duplicate responds as a conflict but audits as a security violation', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(conflictingAtomicPorts(base).ports)

    await expect(
      router.route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_divergence_001'),
        context
      )
    ).resolves.toMatchObject({ response: { ok: true } })

    const outcome = await router.route(
      request('core.tasks.command.v1', { input: { command: 'reopen' } }, 'rpc_divergence_002'),
      context
    )
    if (!outcome.accepted) throw new Error('Expected a broker response.')
    if (outcome.response.ok) throw new Error('Expected a failure response.')

    // Half one: the plugin author is told the truth — a duplicate is a conflict.
    expect(outcome.response.error.code).toBe('PLUGIN_IDEMPOTENCY_CONFLICT')

    // Half two: the audit record for that very same event still says security violation.
    const failures = base.state.auditEvents.filter(({ type }) => type === 'capability.failed')
    expect(failures).toHaveLength(1)
    const failure = failures[0]
    if (failure === undefined) throw new Error('Expected a capability.failed audit event.')
    expect(failure.code).toBe('PLUGIN_SECURITY_VIOLATION')

    // The two taxonomies disagree about one event, on purpose. Deleting or flipping this line is
    // the decision to widen `BrokerAuditEvent['code']` — take it under TD-040's trigger, with the
    // plugin-platform trust-root approval that change requires, not incidentally.
    expect(failure.code === outcome.response.error.code).toBe(false)
  })

  it('still classifies a non-conflict atomic adapter failure as a security violation', async () => {
    const context = createContext()
    const base = createPorts(context)
    const ports: BrokerPorts = {
      ...base.ports,
      idempotency: {
        executeAndCommit: async () => {
          throw new Error('atomic adapter rejected before operation')
        },
      },
    }

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_violation_001'),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(base.state.coreCalls).toHaveLength(0)
  })

  // Measured by mutation testing, not assumed: this witnesses the `!atomicOperationEntered`
  // conjunct, NOT the `instanceof BrokerIdempotencyConflictError` conjunct. The handler throws
  // inside `operation()`, so `atomicOperationEntered` is already true when the catch runs and a
  // conflict branch widened to `if (!atomicOperationEntered)` is unreachable for this scenario —
  // it stays green under that mutation. It goes red only when BOTH conjuncts are removed. Keep it:
  // it is a second witness for the entry conjunct on a non-conflict error class, which is a real
  // scenario. It is not a backup for the error-class conjunct; only `still classifies a
  // non-conflict atomic adapter failure as a security violation` is.
  it('still classifies a failing capability handler as a security violation', async () => {
    const context = createContext()
    const { ports, state } = createPorts(context, {
      core: {
        execute: async () => {
          throw new Error('core rejected the command')
        },
      },
    })

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_violation_002'),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(state.idempotencyCalls).toBe(1)
  })

  // Measured by mutation testing, not assumed: this witnesses the `!atomicOperationEntered`
  // conjunct, NOT the branch's position in the catch. Awaiting `input.operation()` sets both
  // `atomicOperationEntered` and `sideEffectReturned`, so relocating the conflict branch above the
  // indeterminacy guard changes nothing observable here — the branch still carries the entry
  // conjunct and never fires. That mutation is an equivalent mutant against the whole file: 41/41
  // still pass. Keep it: a conflict claimed after a committed side effect is a real scenario worth
  // pinning. But branch ORDERING is currently guarded by no test — see the F-track closure record
  // for the reachable shape (`atomicOperationInvocationViolated` set without `atomicOperationEntered`).
  it('keeps a conflict claimed after a returned side effect indeterminate', async () => {
    const context = createContext()
    const base = createPorts(context)
    const ports: BrokerPorts = {
      ...base.ports,
      idempotency: {
        executeAndCommit: async (input) => {
          await input.operation()
          throw new BrokerIdempotencyConflictError()
        },
      },
    }

    // The side effect was committed, so the conflict must never downgrade to a mundane duplicate.
    await expect(
      createCapabilityBrokerRouter(ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_post_effect_001'),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.coreCalls).toHaveLength(1)
  })

  it('does not report a conflict claimed after the operation was entered', async () => {
    const context = createContext()
    const base = createPorts(context, {
      core: {
        execute: async () => {
          throw new Error('core rejected the command')
        },
      },
    })
    const ports: BrokerPorts = {
      ...base.ports,
      idempotency: {
        executeAndCommit: async (input) => {
          try {
            await input.operation()
          } catch {
            // The operation was entered; a conflict claimed now is not a pre-side-effect duplicate.
          }
          throw new BrokerIdempotencyConflictError()
        },
      },
    }

    await expect(
      createCapabilityBrokerRouter(ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }, 'rpc_entered_001'),
        context
      )
    ).resolves.toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
  })

  it('does not claim failure when a trusted adapter becomes inconsistent after mutation', async () => {
    const context = createContext()
    const invalidOutput = createPorts(context, { core: { execute: async () => undefined } })
    await expect(
      createCapabilityBrokerRouter(invalidOutput.ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(invalidOutput.state.auditEvents.map(({ type }) => type)).not.toContain(
      'capability.failed'
    )

    const afterOperation = createPorts(context, {
      idempotency: {
        executeAndCommit: async (input) => {
          await input.operation()
          throw new Error('durable commit state unknown')
        },
      },
    })
    await expect(
      createCapabilityBrokerRouter(afterOperation.ports).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }),
        context
      )
    ).rejects.toEqual(new BrokerIndeterminateExecutionError())
    expect(afterOperation.state.coreCalls).toHaveLength(1)
    expect(afterOperation.state.auditEvents.map(({ type }) => type)).not.toContain(
      'capability.failed'
    )

    let revoked = false
    const claimedCommitted = createPorts(context)
    const claimedCommittedPorts: BrokerPorts = {
      ...claimedCommitted.ports,
      permissions: {
        reauthorize: async ({ permission }) => ({
          decision: revoked ? 'deny' : 'allow',
          tenantId: context.tenantId,
          installationId: context.installationId,
          pluginId: context.pluginId,
          actor: context.actor,
          permissionEpoch: context.permissionSnapshot.permission_epoch,
          permission,
          declared: true,
          granted: true,
          revoked,
        }),
      },
      idempotency: {
        executeAndCommit: async (input) => {
          revoked = true
          return {
            status: 'committed',
            recordSha256: input.recordSha256,
            result: { result: { ok: true }, sensitiveValues: [] },
            terminalAudit: input.requiredTerminalAudit,
          }
        },
      },
    }
    await expect(
      createCapabilityBrokerRouter(claimedCommittedPorts).route(
        request('core.tasks.command.v1', { input: { command: 'complete' } }),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(claimedCommitted.state.coreCalls).toHaveLength(0)
    expect(claimedCommitted.state.auditEvents.map(({ type }) => type)).not.toContain(
      'capability.failed'
    )
  })

  it.each(['deadline', 'revocation'] as const)(
    'denies a delayed replay when %s invalidates authority inside the atomic adapter',
    async (mode) => {
      const context = createContext()
      let now = new Date('2026-08-14T10:00:00.000Z')
      let revoked = false
      let calls = 0
      let saved:
        | {
            readonly result: {
              readonly result: unknown
              readonly sensitiveValues: readonly string[]
            }
            readonly terminalAudit: Parameters<
              BrokerPorts['idempotency']['executeAndCommit']
            >[0]['requiredTerminalAudit']
          }
        | undefined
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        clock: { now: () => now },
        permissions: {
          reauthorize: async ({ permission }) => ({
            decision: revoked ? 'deny' : 'allow',
            tenantId: context.tenantId,
            installationId: context.installationId,
            pluginId: context.pluginId,
            actor: context.actor,
            permissionEpoch: context.permissionSnapshot.permission_epoch,
            permission,
            declared: true,
            granted: true,
            revoked,
          }),
        },
        idempotency: {
          executeAndCommit: async (input) => {
            calls += 1
            if (calls === 1) {
              const result = await input.operation()
              saved = { result, terminalAudit: input.requiredTerminalAudit }
              return { status: 'committed', recordSha256: input.recordSha256, ...saved }
            }
            if (mode === 'deadline') now = new Date('2026-08-14T12:00:00.000Z')
            else revoked = true
            if (saved === undefined) throw new Error('missing committed replay fixture')
            return { status: 'replayed', recordSha256: input.recordSha256, ...saved }
          },
        },
      }
      const router = createCapabilityBrokerRouter(ports)
      const first = request(
        'core.tasks.command.v1',
        { input: { command: 'complete' } },
        'rpc_first_attempt'
      )
      await expect(router.route(first, context)).resolves.toMatchObject({ response: { ok: true } })
      await expect(
        router.route({ ...first, id: 'rpc_second_attempt' }, context)
      ).resolves.toMatchObject({
        response: { ok: false, error: { code: 'PLUGIN_CAPABILITY_DENIED' } },
      })
      expect(base.state.coreCalls).toHaveLength(1)
    }
  )

  it('does not release a secret when authority expires while the secret port is pending', async () => {
    const context = createContext()
    let now = new Date('2026-08-14T10:00:00.000Z')
    const base = createPorts(context)
    const ports: BrokerPorts = {
      ...base.ports,
      clock: { now: () => now },
      secrets: {
        get: async () => {
          now = new Date('2026-08-14T12:00:00.000Z')
          return { value: 'must-not-be-released' }
        },
      },
    }
    const outcome = await createCapabilityBrokerRouter(ports).route(
      request('secrets.get.v1', { key: 'API_TOKEN' }, 'rpc_secret_attempt'),
      context
    )
    expect(outcome).toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_CAPABILITY_DENIED' } },
      sensitiveValues: [],
    })
    expect(JSON.stringify(outcome)).not.toContain('must-not-be-released')
    expect(base.state.registeredSensitiveValues).toEqual([])
  })

  it.each([
    null,
    { status: 'replayed' },
    { status: 'committed', result: null, terminalAudit: {} },
    {
      status: 'replayed',
      result: { result: { ok: true }, sensitiveValues: [] },
      terminalAudit: null,
    },
    {
      status: 'replayed',
      result: { result: { ok: true }, sensitiveValues: [] },
      terminalAudit: {},
      unsigned_extra: true,
    },
  ])('classifies malformed atomic output as indeterminate: %j', async (atomicOutput) => {
    const context = createContext()
    const base = createPorts(context, {
      idempotency: {
        executeAndCommit: async (input) =>
          (atomicOutput === null
            ? null
            : { recordSha256: input.recordSha256, ...atomicOutput }) as never,
      },
    })
    await expect(
      createCapabilityBrokerRouter(base.ports).route(
        request(
          'core.tasks.command.v1',
          { input: { command: 'complete' } },
          'rpc_atomic_malformed'
        ),
        context
      )
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(base.state.auditEvents.map(({ type }) => type)).not.toContain('capability.failed')
  })

  it.each(['throwing-accessor', 'throwing-proxy', 'nested-proxy'] as const)(
    'classifies %s atomic output as indeterminate without recording definite failure',
    async (mode) => {
      const context = createContext()
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        idempotency: {
          executeAndCommit: async (input) => {
            if (mode === 'throwing-proxy') {
              return new Proxy(
                {},
                {
                  ownKeys: () => {
                    throw new Error('atomic ownKeys unavailable')
                  },
                }
              ) as never
            }
            const result =
              mode === 'nested-proxy'
                ? new Proxy(
                    { result: { ok: true }, sensitiveValues: [] },
                    {
                      getOwnPropertyDescriptor: () => {
                        throw new Error('atomic result descriptor unavailable')
                      },
                    }
                  )
                : Object.defineProperty({ sensitiveValues: [] }, 'result', {
                    enumerable: true,
                    get: () => {
                      throw new Error('atomic result unavailable')
                    },
                  })
            return {
              status: 'committed',
              recordSha256: input.recordSha256,
              result,
              terminalAudit: input.requiredTerminalAudit,
            } as never
          },
        },
      }

      await expect(
        createCapabilityBrokerRouter(ports).route(
          request(
            'core.tasks.command.v1',
            { input: { command: 'complete' } },
            `rpc_atomic_${mode.replace(/-/g, '_')}`
          ),
          context
        )
      ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
      expect(base.state.coreCalls).toHaveLength(0)
      expect(base.state.auditEvents.map(({ type }) => type)).not.toContain('capability.failed')
    }
  )

  it('enforces plugin-owned event intent and passes authoritative subject and canonical key to Core', async () => {
    const context = createContext({ pluginSlug: 'hello-plugin' })
    const base = createPorts(context)
    const valid = request('events.emit.v1', {
      type: 'plugin.hello-plugin.item-created.v1',
      subject: 'task/task_1',
      data: { ok: true },
    })
    await expect(
      createCapabilityBrokerRouter(base.ports).route(valid, context)
    ).resolves.toMatchObject({
      response: { ok: true, result: { event_id: IDS.event, accepted: true } },
    })
    expect(base.state.coreCalls[0]).toMatchObject({
      method: 'events.emit.v1',
      subject: {
        tenantId: IDS.tenant,
        installationId: IDS.installation,
        pluginId: IDS.plugin,
        pluginSlug: 'hello-plugin',
      },
      input: valid.params,
      idempotencyKey: 'canonical-invocation-key',
    })

    const candidates = [
      request('events.emit.v1', {
        type: 'plugin.other-plugin.item-created.v1',
        data: {},
      }),
      request('events.emit.v1', { type: 'core.task.created.v1', data: {} }),
      request('events.emit.v1', {
        type: 'plugin.hello-plugin.item-created.v1',
        tenant_id: IDS.tenant,
        source: 'spoofed',
        producer: { id: 'spoofed', sequence: 1 },
        id: IDS.event,
        time: '2026-08-14T10:00:00.000Z',
        data: {},
      }),
    ]
    for (const [index, candidate] of candidates.entries()) {
      const negativeContext = createContext({ idempotencyKey: `negative-event-${index}` })
      const negative = createPorts(negativeContext)
      const outcome = await createCapabilityBrokerRouter(negative.ports).route(
        candidate,
        negativeContext
      )
      if (candidate.params.type.startsWith('plugin.other-plugin.')) {
        expect(outcome).toMatchObject({ response: { ok: false } })
      } else {
        expect(outcome).toEqual({ accepted: false, response: null, sensitiveValues: [] })
      }
      expect(negative.state.coreCalls).toHaveLength(0)
    }

    const changedPluginContext = createContext({
      pluginSlug: 'other-plugin',
      attemptId: IDS.secondAttempt,
    })
    await expect(
      createCapabilityBrokerRouter(base.ports).route(
        { ...valid, id: 'rpc_changed_plugin_retry' },
        changedPluginContext
      )
    ).resolves.toMatchObject({ response: { ok: false } })
    expect(base.state.coreCalls).toHaveLength(1)
  })

  it('hashes the complete record while excluding attempt and RPC IDs from stable replay identity', () => {
    const firstContext = createContext()
    const retryContext = createContext({ attemptId: IDS.secondAttempt })
    const firstRequest = request(
      'core.tasks.read.v1',
      { input: { task_id: 'task_1' } },
      'rpc_first_attempt'
    )
    const retryRequest = { ...firstRequest, id: 'rpc_second_attempt' }
    const original = buildBrokerIdempotencyRecord(firstContext, firstRequest)
    const retry = buildBrokerIdempotencyRecord(retryContext, retryRequest)
    expect(retry).toEqual(original)
    expect(sha256BrokerIdempotencyKey(retry)).toBe(sha256BrokerIdempotencyKey(original))
    expect(sha256BrokerIdempotencyRecord(retry)).toBe(sha256BrokerIdempotencyRecord(original))

    const omittedNetworkDefaults = buildBrokerIdempotencyRecord(
      firstContext,
      request('network.fetch.v1', { url: 'https://EXAMPLE.test.:443/a/../resource' })
    )
    const explicitNetworkDefaults = buildBrokerIdempotencyRecord(
      firstContext,
      request('network.fetch.v1', {
        url: 'https://example.test/resource',
        method: 'GET' as const,
        headers: {},
        timeout_ms: 30_000,
        max_response_bytes: MAX_INLINE_PAYLOAD_BYTES,
      })
    )
    expect(explicitNetworkDefaults.operation).toEqual(omittedNetworkDefaults.operation)
    expect(sha256BrokerIdempotencyRecord(explicitNetworkDefaults)).toBe(
      sha256BrokerIdempotencyRecord(omittedNetworkDefaults)
    )

    const omittedStorageDefaults = buildBrokerIdempotencyRecord(
      firstContext,
      request('storage.query.v1', { sql: 'select 1' })
    )
    const explicitStorageDefaults = buildBrokerIdempotencyRecord(
      firstContext,
      request('storage.query.v1', {
        sql: 'select 1',
        parameters: [],
        max_rows: 10_000,
        timeout_ms: 30_000,
      })
    )
    expect(explicitStorageDefaults.operation).toEqual(omittedStorageDefaults.operation)

    const digest = sha256BrokerIdempotencyRecord(original)
    const mutations: BrokerIdempotencyRecord[] = [
      { ...original, record_version: 2 as 1 },
      { ...original, record_context: 'changed' as BrokerIdempotencyRecord['record_context'] },
      { ...original, tenant_id: IDS.installation },
      { ...original, installation_id: IDS.tenant },
      { ...original, plugin_id: IDS.tenant },
      { ...original, plugin_slug: 'other-plugin' },
      { ...original, actor: { ...original.actor, actor_id: IDS.tenant } },
      { ...original, permission_snapshot_sha256: 'd'.repeat(64) },
      { ...original, dispatch_id: IDS.attempt },
      { ...original, idempotency_key: 'changed-key' },
      { ...original, method: 'core.tasks.command.v1' },
      { ...original, operation_sequence: 1 },
      { ...original, policy_authority: { kind: 'changed' } },
      { ...original, operation: { input: { task_id: 'task_2' } } },
      { ...original, unsigned_extra: true } as BrokerIdempotencyRecord,
    ]
    for (const mutation of mutations) {
      expect(sha256BrokerIdempotencyRecord(mutation)).not.toBe(digest)
    }
  })

  it('admits the child-stable operation tag into the stable key without moving tag-less digests', () => {
    const context = createContext()
    const taglessRequest = request(
      'core.tasks.read.v1',
      { input: { task_id: 'task_1' } },
      'rpc_tagless_attempt'
    )
    const tagless = buildBrokerIdempotencyRecord(context, taglessRequest)
    // Tag-less records carry no tag key at all, so their key and record digests are exactly the
    // pre-tag values (demo neutrality for non-SDK callers and already-committed records).
    expect('operation_sequence' in tagless).toBe(false)

    const taggedOne = buildBrokerIdempotencyRecord(context, {
      ...taglessRequest,
      id: 'rpc_tagged_attempt',
      operation_sequence: 1,
    })
    const taggedTwo = buildBrokerIdempotencyRecord(context, {
      ...taglessRequest,
      id: 'rpc_tagged_attempt',
      operation_sequence: 2,
    })
    expect(taggedOne.operation_sequence).toBe(1)
    expect(sha256BrokerIdempotencyKey(taggedOne)).not.toBe(sha256BrokerIdempotencyKey(tagless))
    expect(sha256BrokerIdempotencyKey(taggedTwo)).not.toBe(sha256BrokerIdempotencyKey(tagless))
    expect(sha256BrokerIdempotencyKey(taggedTwo)).not.toBe(sha256BrokerIdempotencyKey(taggedOne))
    expect(sha256BrokerIdempotencyRecord(taggedOne)).not.toBe(
      sha256BrokerIdempotencyRecord(tagless)
    )

    // The tag is replay identity, not operation content: the logical operation stays identical.
    expect(taggedOne.operation).toEqual(tagless.operation)
    // RPC ID changes remain excluded from replay identity even when a tag is present.
    const retagged = buildBrokerIdempotencyRecord(context, {
      ...taglessRequest,
      id: 'rpc_tagged_retry',
      operation_sequence: 1,
    })
    expect(sha256BrokerIdempotencyKey(retagged)).toBe(sha256BrokerIdempotencyKey(taggedOne))
    expect(sha256BrokerIdempotencyRecord(retagged)).toBe(sha256BrokerIdempotencyRecord(taggedOne))
  })
})
