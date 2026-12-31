import { PassThrough, Writable } from 'node:stream'
import {
  MAX_CAPABILITY_FRAME_BYTES,
  MAX_RPC_PARALLELISM,
  PluginInvocationEnvelopeSchema,
  type CapabilityMethodV1,
  type CapabilityRpcParamsV1For,
  type CapabilityRpcResultV1For,
  type PluginInvocationEnvelope,
  type SecretReferenceResolutionContextV1,
  type SecretReferenceV1,
} from '@sara/plugin-contracts'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { invokePlugin, runPluginBootstrap } from './bootstrap'
import { CapabilityClient } from './capabilities'
import { PluginSdkError, sanitizeText } from './errors'
import {
  CapabilityFrameDecoder,
  encodeCapabilityFrame,
  encodeCapabilityRequestFrame,
  encodeCapabilityResponseFrame,
} from './framing'
import { PluginLogger, redactLogValue } from './logging'
import { definePlugin } from './registry'
import { createMemoryCapabilityHarness, invocationLine } from './testing'

const UUIDS = {
  plugin: '00000000-0000-4000-8000-000000000001',
  installation: '00000000-0000-4000-8000-000000000002',
  actor: '00000000-0000-4000-8000-000000000003',
  tenant: '00000000-0000-4000-8000-000000000004',
  release: '00000000-0000-4000-8000-000000000006',
  version: '00000000-0000-4000-8000-000000000007',
  snapshot: '00000000-0000-4000-8000-000000000008',
  authorization: '00000000-0000-4000-8000-000000000009',
  attempt: '00000000-0000-4000-8000-000000000010',
  dispatch: '00000000-0000-4000-8000-000000000011',
  attestation: '00000000-0000-4000-8000-000000000012',
} as const

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

const SECRET_REFERENCE_CONTEXT = {
  tenant_id: UUIDS.tenant,
  installation_id: UUIDS.installation,
  attempt_id: UUIDS.attempt,
  permission_epoch: 3,
} as const satisfies SecretReferenceResolutionContextV1

const secretReferenceFor = (
  issuedForRpcId: string,
  overrides: Partial<SecretReferenceV1> = {}
): SecretReferenceV1 => ({
  reference_version: 1,
  kind: 'secret_handle',
  handle_id: 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
  issued_for_rpc_id: issuedForRpcId,
  ...SECRET_REFERENCE_CONTEXT,
  ...overrides,
})

const COMPILE_TIME_CAPABILITY_PARAMS = {
  'runtime.log.v1': { level: 'info', message: 'compile-time fixture' },
  'storage.query.v1': { sql: 'select 1' },
  'storage.transaction.v1': { statements: [{ sql: 'select 1' }] },
  'secrets.get.v1': { key: 'SERVICE_TOKEN' },
  'network.fetch.v1': { url: 'https://service.example/v1/items' },
  'events.emit.v1': { type: 'plugin.test.v1', data: {} },
  'core.tasks.read.v1': { input: {} },
  'core.tasks.command.v1': { input: {} },
  'core.notifications.create.v1': { input: {} },
  'core.entities.open_link.v1': { input: {} },
  'core.ai.generate.v1': { input: {} },
} satisfies { readonly [M in CapabilityMethodV1]: CapabilityRpcParamsV1For<M> }

const assertStrictCapabilityCallTypes = (
  client: CapabilityClient,
  reference: SecretReferenceV1
): void => {
  const secret = client.call('secrets.get.v1', COMPILE_TIME_CAPABILITY_PARAMS['secrets.get.v1'])
  expectTypeOf(secret).toEqualTypeOf<Promise<SecretReferenceV1>>()
  const network = client.call('network.fetch.v1', {
    ...COMPILE_TIME_CAPABILITY_PARAMS['network.fetch.v1'],
    authorization: { scheme: 'bearer', secret_reference: reference },
  })
  expectTypeOf(network).toEqualTypeOf<Promise<CapabilityRpcResultV1For<'network.fetch.v1'>>>()
  void client.call('network.fetch.v1', {
    ...COMPILE_TIME_CAPABILITY_PARAMS['network.fetch.v1'],
    // @ts-expect-error Bearer authorization requires the structured wrapper.
    authorization: reference,
  })
  // @ts-expect-error A secret result is an opaque reference, never plaintext.
  const plaintext: Promise<string> = secret
  void plaintext
}
void assertStrictCapabilityCallTypes

const makeInvocation = (
  overrides: Partial<PluginInvocationEnvelope> = {}
): PluginInvocationEnvelope =>
  PluginInvocationEnvelopeSchema.parse({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: UUIDS.dispatch,
    attempt_id: UUIDS.attempt,
    handler_key: 'test.health',
    invocation_type: 'test',
    idempotency_requirement: 'required',
    idempotency_key: 'once',
    deadline_at: '2099-08-14T10:05:00.000Z',
    launch_authorization: {
      schema_version: 1,
      authorization_id: UUIDS.authorization,
      issuer: 'sara-core',
      issued_at: '2099-08-14T10:00:00.000Z',
      expires_at: '2099-08-14T10:05:00.000Z',
      tenant_id: UUIDS.tenant,
      installation_id: UUIDS.installation,
      plugin_id: UUIDS.plugin,
      plugin_version_id: UUIDS.version,
      plugin_slug: 'test-plugin',
      plugin_version: '1.2.3',
      immutable_release_id: UUIDS.release,
      bundle_sha256: SHA_A,
      content_tree_sha256: SHA_B,
      manifest_sha256: SHA_A,
      release_verification_attestation_id: UUIDS.attestation,
      release_verification_attestation_sha256: SHA_B,
      backend_entrypoint: 'backend/index.mjs',
      backend_entrypoint_sha256: SHA_A,
      permission_snapshot_sha256: SHA_B,
    },
    actor: { actor_id: UUIDS.actor, actor_type: 'user', scopes: ['plugin.view'] },
    permission_snapshot: {
      snapshot_id: UUIDS.snapshot,
      permission_epoch: 3,
      declared: ['plugin.view'],
      installation_grants_sha256: SHA_A,
      actor_scopes: ['plugin.view'],
      platform_limits_sha256: SHA_A,
      effective_capabilities: ['plugin.view'],
      snapshot_sha256: SHA_B,
      created_at: '2099-08-14T10:00:00.000Z',
    },
    settings: {},
    input: {},
    ...overrides,
  })

describe('plugin registry', () => {
  it('uses manifest handler keys and freezes the registry', () => {
    const plugin = definePlugin({ handlers: { 'test.health': () => ({ ok: true }) } })
    expect(Object.keys(plugin.handlers)).toEqual(['test.health'])
    expect(Object.isFrozen(plugin)).toBe(true)
    expect(Object.isFrozen(plugin.handlers)).toBe(true)
  })

  it('rejects export names and malformed keys', () => {
    expect(() => definePlugin({ handlers: { testHealth: () => null } })).toThrow(
      'Invalid manifest handler key'
    )
  })
})

describe('capability framing and client', () => {
  it('writes a golden unsigned big-endian byte-length header', () => {
    const frame = encodeCapabilityFrame({})
    expect([...frame.subarray(0, 4)]).toEqual([0, 0, 0, 2])
    expect(frame.readUInt32BE(0)).toBe(Buffer.byteLength('{}', 'utf8'))
    expect(frame.subarray(4).toString('utf8')).toBe('{}')
  })

  it('keeps strict SDK request and response frames byte-compatible with v1 framing', () => {
    const request = {
      v: 1,
      id: 'rpc_framing_compatibility',
      method: 'runtime.log.v1',
      params: { level: 'info', message: 'compatible' },
    } as const
    const response = { v: 1, id: request.id, ok: true, result: null } as const
    expect(encodeCapabilityRequestFrame(request)).toEqual(encodeCapabilityFrame(request))
    expect(encodeCapabilityResponseFrame(request, response)).toEqual(
      encodeCapabilityFrame(response)
    )
  })

  it('decodes split length-prefixed UTF-8 frames', () => {
    const frame = encodeCapabilityFrame({ value: 'Grüße 👋' })
    const decoder = new CapabilityFrameDecoder()
    expect(decoder.push(frame.subarray(0, 3))).toEqual([])
    expect(decoder.push(frame.subarray(3, 8))).toEqual([])
    expect(decoder.push(frame.subarray(8))).toEqual([{ value: 'Grüße 👋' }])
    expect(() => decoder.finish()).not.toThrow()

    const coalesced = new CapabilityFrameDecoder()
    expect(
      coalesced.push(
        Buffer.concat([encodeCapabilityFrame({ first: 1 }), encodeCapabilityFrame({ second: 2 })])
      )
    ).toEqual([{ first: 1 }, { second: 2 }])
  })

  it('rejects oversized, incomplete, and invalid UTF-8 frames', () => {
    const maximumFrame = encodeCapabilityFrame('a'.repeat(MAX_CAPABILITY_FRAME_BYTES - 2))
    expect(maximumFrame.readUInt32BE(0)).toBe(MAX_CAPABILITY_FRAME_BYTES)
    expect(maximumFrame).toHaveLength(MAX_CAPABILITY_FRAME_BYTES + 4)
    expect(() => encodeCapabilityFrame('a'.repeat(MAX_CAPABILITY_FRAME_BYTES - 1))).toThrow(
      PluginSdkError
    )
    expect(() => encodeCapabilityFrame({ value: 'ü'.repeat(MAX_CAPABILITY_FRAME_BYTES) })).toThrow(
      PluginSdkError
    )
    const incomplete = new CapabilityFrameDecoder()
    incomplete.push(Buffer.from([0, 0, 0, 2, 0x7b]))
    expect(() => incomplete.finish()).toThrow('incomplete frame')
    const invalidUtf8 = new CapabilityFrameDecoder()
    expect(() => invalidUtf8.push(Buffer.from([0, 0, 0, 1, 0xff]))).toThrow('UTF-8 JSON')
  })

  it('correlates responses deterministically and preserves broker errors', async () => {
    const harness = createMemoryCapabilityHarness((request) =>
      request.method === 'storage.query.v1'
        ? {
            v: 1,
            id: request.id,
            ok: true,
            result: { rows: [], row_count: 0, truncated: false },
          }
        : {
            v: 1,
            id: request.id,
            ok: false,
            error: {
              code: 'PLUGIN_CAPABILITY_DENIED',
              message: 'denied',
              retryable: false,
            },
          }
    )
    await expect(harness.client.call('storage.query.v1', { sql: 'select' })).resolves.toEqual({
      rows: [],
      row_count: 0,
      truncated: false,
    })
    await expect(harness.client.call('secrets.get.v1', { key: 'API_TOKEN' })).rejects.toMatchObject(
      {
        code: 'PLUGIN_CAPABILITY_DENIED',
        message: 'denied',
      }
    )
    expect(harness.requests.map(({ id }) => id)).toEqual([
      'rpc_memory_00000001',
      'rpc_memory_00000002',
    ])
    harness.close()
  })

  it('tags every issued request with a per-method child-stable operation sequence', async () => {
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result:
        request.method === 'storage.query.v1' ? { rows: [], row_count: 0, truncated: false } : null,
    }))
    await harness.client.call('runtime.log.v1', { level: 'info', message: 'first' })
    await harness.client.call('storage.query.v1', { sql: 'select 1' })
    await harness.client.call('runtime.log.v1', { level: 'info', message: 'second' })
    expect(
      harness.requests.map(({ method, operation_sequence }) => [method, operation_sequence])
    ).toEqual([
      ['runtime.log.v1', 1],
      ['storage.query.v1', 1],
      ['runtime.log.v1', 2],
    ])
    harness.close()
  })

  it('rejects plaintext and method-mismatched success responses', async () => {
    const plaintextRequest = new PassThrough()
    const plaintextResponse = new PassThrough()
    const plaintextClient = new CapabilityClient({
      request: plaintextRequest,
      response: plaintextResponse,
      idFactory: () => 'rpc_plaintext_response',
      secretReferenceContext: SECRET_REFERENCE_CONTEXT,
    })
    const plaintext = plaintextClient.call('secrets.get.v1', { key: 'SERVICE_TOKEN' })
    plaintextResponse.write(
      encodeCapabilityFrame({
        v: 1,
        id: 'rpc_plaintext_response',
        ok: true,
        result: { value: 'plaintext-secret' },
      })
    )
    await expect(plaintext).rejects.toMatchObject({ code: 'PLUGIN_PROTOCOL_UNSUPPORTED' })

    const wrongMethodRequest = new PassThrough()
    const wrongMethodResponse = new PassThrough()
    const wrongMethodClient = new CapabilityClient({
      request: wrongMethodRequest,
      response: wrongMethodResponse,
      idFactory: () => 'rpc_wrong_method_result',
    })
    const wrongMethod = wrongMethodClient.call('storage.query.v1', { sql: 'select 1' })
    wrongMethodResponse.write(
      encodeCapabilityFrame({ v: 1, id: 'rpc_wrong_method_result', ok: true, result: null })
    )
    await expect(wrongMethod).rejects.toMatchObject({ code: 'PLUGIN_PROTOCOL_UNSUPPORTED' })
  })

  it('rejects opaque references whose invocation context does not match', async () => {
    const request = new PassThrough()
    const response = new PassThrough()
    const client = new CapabilityClient({
      request,
      response,
      idFactory: () => 'rpc_context_mismatch',
      secretReferenceContext: SECRET_REFERENCE_CONTEXT,
    })
    const pending = client.call('secrets.get.v1', { key: 'SERVICE_TOKEN' })
    response.write(
      encodeCapabilityFrame({
        v: 1,
        id: 'rpc_context_mismatch',
        ok: true,
        result: secretReferenceFor('rpc_context_mismatch', {
          attempt_id: '00000000-0000-4000-8000-000000000099',
        }),
      })
    )
    await expect(pending).rejects.toMatchObject({ code: 'PLUGIN_PROTOCOL_UNSUPPORTED' })
  })

  it('keeps a same-context syntactic reference opaque without claiming issuance', async () => {
    const harness = createMemoryCapabilityHarness(
      (request) => ({
        v: 1,
        id: request.id,
        ok: true,
        result: secretReferenceFor(request.id, {
          handle_id: 'sr1_AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI',
        }),
      }),
      { secretReferenceContext: SECRET_REFERENCE_CONTEXT }
    )
    const reference = await harness.client.call('secrets.get.v1', { key: 'SERVICE_TOKEN' })
    expect(reference).toMatchObject({
      kind: 'secret_handle',
      issued_for_rpc_id: 'rpc_memory_00000001',
      ...SECRET_REFERENCE_CONTEXT,
    })
    expect(reference).not.toHaveProperty('value')
    expect(Object.isFrozen(reference)).toBe(true)
    expectTypeOf(reference).toEqualTypeOf<SecretReferenceV1>()
    harness.close()
  })

  it('constructs the public opaque secret-to-network Bearer flow without resolving it', async () => {
    const harness = createMemoryCapabilityHarness(
      (request) => {
        if (request.method === 'secrets.get.v1') {
          return { v: 1, id: request.id, ok: true, result: secretReferenceFor(request.id) }
        }
        return {
          v: 1,
          id: request.id,
          ok: true,
          result: { status: 200, headers: {}, body_base64: '', truncated: false },
        }
      },
      { secretReferenceContext: SECRET_REFERENCE_CONTEXT }
    )
    const reference = await harness.client.call('secrets.get.v1', { key: 'SERVICE_TOKEN' })
    await expect(
      harness.client.call('network.fetch.v1', {
        url: 'https://service.example/v1/items',
        authorization: { scheme: 'bearer', secret_reference: reference },
      })
    ).resolves.toMatchObject({ status: 200 })
    expect(harness.requests[1]).toMatchObject({
      method: 'network.fetch.v1',
      params: {
        authorization: { scheme: 'bearer', secret_reference: reference },
      },
    })
    harness.close()
  })

  it('rejects references in generic data and raw authorization headers before transport', async () => {
    const request = new PassThrough()
    const response = new PassThrough()
    const client = new CapabilityClient({ request, response, idFactory: () => 'rpc_invalid_place' })
    const writes = vi.fn()
    request.on('data', writes)
    const reference = secretReferenceFor('rpc_secret_source')

    await expect(
      client.call('runtime.log.v1', {
        level: 'info',
        message: 'invalid',
        metadata: { reference },
      } as never)
    ).rejects.toMatchObject({ code: 'PLUGIN_VALIDATION_FAILED' })
    await expect(
      client.call('network.fetch.v1', {
        url: 'https://service.example/v1/items',
        headers: { authorization: reference.handle_id },
      })
    ).rejects.toMatchObject({ code: 'PLUGIN_VALIDATION_FAILED' })
    expect(writes).not.toHaveBeenCalled()
    client.close()
  })

  it('bounds pending requests and drops a late response after abort', async () => {
    let release: ((response: { v: 1; id: string; ok: true; result: null }) => void) | undefined
    const harness = createMemoryCapabilityHarness(
      (request) =>
        new Promise((resolve) => {
          release = () => resolve({ v: 1, id: request.id, ok: true, result: null })
        }),
      { maximumPending: 1 }
    )
    const controller = new AbortController()
    const first = harness.client.call(
      'runtime.log.v1',
      { level: 'info', message: 'first' },
      { signal: controller.signal }
    )
    await vi.waitFor(() => expect(harness.requests).toHaveLength(1))
    await expect(
      harness.client.call('runtime.log.v1', { level: 'info', message: 'second' })
    ).rejects.toMatchObject({ code: 'PLUGIN_RATE_LIMITED' })
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'PLUGIN_DISPATCH_CANCELLED' })
    release?.({ v: 1, id: harness.requests[0]!.id, ok: true, result: null })
    await new Promise((resolve) => setImmediate(resolve))
    expect(harness.client.pendingCount).toBe(0)
    harness.close()
  })

  it('defaults to exactly eight pending capability requests', async () => {
    expect(MAX_RPC_PARALLELISM).toBe(8)
    const harness = createMemoryCapabilityHarness(() => new Promise(() => undefined))
    const pending = Array.from({ length: 8 }, (_, index) =>
      harness.client.call('runtime.log.v1', { level: 'info', message: `pending ${index}` })
    )
    await vi.waitFor(() => expect(harness.client.pendingCount).toBe(8))
    await expect(
      harness.client.call('runtime.log.v1', { level: 'info', message: 'overflow' })
    ).rejects.toMatchObject({ code: 'PLUGIN_RATE_LIMITED' })
    harness.close()
    await Promise.allSettled(pending)
  })

  it('rejects unknown response IDs as a protocol violation', async () => {
    const request = new PassThrough()
    const response = new PassThrough()
    const client = new CapabilityClient({ request, response, idFactory: () => 'rpc_expected1' })
    const pending = client.call('runtime.log.v1', { level: 'info', message: 'pending' })
    response.write(encodeCapabilityFrame({ v: 1, id: 'rpc_unknown12', ok: true, result: null }))
    await expect(pending).rejects.toMatchObject({ code: 'PLUGIN_PROTOCOL_UNSUPPORTED' })
  })

  it('rejects pending requests when the response channel closes', async () => {
    const request = new PassThrough()
    const response = new PassThrough()
    const client = new CapabilityClient({ request, response, idFactory: () => 'rpc_expected2' })
    const pending = client.call('runtime.log.v1', { level: 'info', message: 'pending' })
    response.end()
    await expect(pending).rejects.toMatchObject({ code: 'PLUGIN_RUNNER_CRASH' })
    await expect(
      client.call('runtime.log.v1', { level: 'info', message: 'closed' })
    ).rejects.toMatchObject({ code: 'PLUGIN_RUNNER_CRASH' })
  })

  it('settles a backpressured request when its writable silently closes', async () => {
    const request = new Writable({
      highWaterMark: 1,
      write: () => undefined,
    })
    const response = new PassThrough()
    const client = new CapabilityClient({ request, response, idFactory: () => 'rpc_expected3' })
    const pending = client.call('runtime.log.v1', { level: 'info', message: 'pending' })
    await vi.waitFor(() => expect(client.pendingCount).toBe(1))
    request.destroy()
    await expect(pending).rejects.toMatchObject({ code: 'PLUGIN_RUNNER_CRASH' })
    await expect(
      client.call('runtime.log.v1', { level: 'info', message: 'closed' })
    ).rejects.toMatchObject({ code: 'PLUGIN_RUNNER_CRASH' })
    response.destroy()
  })
})

describe('logging and invocation', () => {
  it('redacts secret-shaped metadata and never serializes stacks', () => {
    const value = redactLogValue({
      password: 'open-sesame',
      nested: { authorization: 'Bearer abc', safe: 'Bearer abc' },
      failure: Object.assign(new Error('secret'), { stack: 'TOP SECRET STACK' }),
    })
    const serialized = JSON.stringify(value)
    expect(serialized).not.toContain('open-sesame')
    expect(serialized).not.toContain('TOP SECRET STACK')
    expect(serialized).not.toContain('Bearer abc')
    expect(serialized).toContain('[REDACTED]')
  })

  it('redacts cyclic arrays and truncates at UTF-8 byte boundaries', () => {
    const cyclic: unknown[] = []
    cyclic.push(cyclic)
    expect(redactLogValue(cyclic)).toEqual(['[Circular]'])
    const bounded = sanitizeText('😀x', 4)
    expect(bounded).toBe('😀')
    expect(Buffer.byteLength(bounded, 'utf8')).toBe(4)
  })

  it('emits structured redacted logs through the broker', async () => {
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))
    const logger = new PluginLogger(harness.client, new AbortController().signal, Date.now() + 1000)
    await logger.info('authorization=abcd', { apiToken: 'secret-value', count: 2 })
    expect(harness.requests[0]).toMatchObject({
      method: 'runtime.log.v1',
      params: {
        message: '[REDACTED]',
        metadata: { apiToken: '[REDACTED]', count: 2 },
      },
    })
    harness.close()
  })

  it('returns one safe terminal failure without leaking thrown secrets or stacks', async () => {
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))
    const plugin = definePlugin({
      handlers: {
        'test.health': () => {
          const error = new Error('password=hunter2')
          error.stack = 'PRIVATE STACK'
          throw error
        },
      },
    })
    const result = await invokePlugin(plugin, makeInvocation(), harness.client)
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'PLUGIN_RUNNER_CRASH', message: 'Plugin handler failed.' },
    })
    expect(JSON.stringify(result)).not.toContain('hunter2')
    expect(JSON.stringify(result)).not.toContain('PRIVATE STACK')
    harness.close()
  })

  it('does not start an expired invocation and rejects oversized results structurally', async () => {
    const handler = vi.fn(() => 'x'.repeat(300_000))
    const plugin = definePlugin({ handlers: { 'test.health': handler } })
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))
    const expired = await invokePlugin(plugin, makeInvocation(), harness.client, {
      now: () => Date.parse('2100-01-01T00:00:00.000Z'),
    })
    expect(expired).toMatchObject({ ok: false, error: { code: 'PLUGIN_DISPATCH_TIMEOUT' } })
    expect(handler).not.toHaveBeenCalled()

    const oversized = await invokePlugin(plugin, makeInvocation(), harness.client)
    expect(oversized).toMatchObject({
      ok: false,
      error: { code: 'PLUGIN_RESULT_LIMIT_EXCEEDED' },
    })
    harness.close()
  })

  it('observes a deadline reached between admission and timer scheduling', async () => {
    const deadlineAt = Date.parse(makeInvocation().deadline_at)
    const handler = vi.fn(async () => new Promise<never>(() => undefined))
    const plugin = definePlugin({ handlers: { 'test.health': handler } })
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))
    const clock = vi
      .fn()
      .mockReturnValueOnce(deadlineAt - 1)
      .mockReturnValue(deadlineAt)
    const setTimer = vi.fn(
      (_callback: () => void, _delay: number): ReturnType<typeof setTimeout> => {
        throw new Error('deadline timer must not be scheduled')
      }
    )

    await expect(
      invokePlugin(plugin, makeInvocation(), harness.client, {
        now: clock,
        setTimer,
      })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'PLUGIN_DISPATCH_TIMEOUT' },
    })
    expect(handler).not.toHaveBeenCalled()
    expect(setTimer).not.toHaveBeenCalled()
    harness.close()
  })

  it('clears the scheduled deadline timer after handler completion', async () => {
    const invocation = makeInvocation()
    const deadlineAt = Date.parse(invocation.deadline_at)
    const timer = {} as ReturnType<typeof setTimeout>
    const setTimer = vi.fn(() => timer)
    const clearTimer = vi.fn()
    const plugin = definePlugin({ handlers: { 'test.health': () => null } })
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))

    await expect(
      invokePlugin(plugin, invocation, harness.client, {
        now: () => deadlineAt - 1,
        setTimer,
        clearTimer,
      })
    ).resolves.toMatchObject({ ok: true, result: null })
    expect(setTimer).toHaveBeenCalledOnce()
    expect(clearTimer).toHaveBeenCalledOnce()
    expect(clearTimer).toHaveBeenCalledWith(timer)
    harness.close()
  })

  it('propagates external cancellation to handlers and returns one cancellation result', async () => {
    const controller = new AbortController()
    let observedSignal: AbortSignal | undefined
    const plugin = definePlugin({
      handlers: {
        'test.health': async (_input, context) => {
          observedSignal = context.signal
          await new Promise(() => undefined)
          return null
        },
      },
    })
    const harness = createMemoryCapabilityHarness((request) => ({
      v: 1,
      id: request.id,
      ok: true,
      result: null,
    }))
    const resultPromise = invokePlugin(plugin, makeInvocation(), harness.client, {
      signal: controller.signal,
    })
    await vi.waitFor(() => expect(observedSignal).toBeDefined())
    controller.abort()
    await expect(resultPromise).resolves.toMatchObject({
      ok: false,
      error: { code: 'PLUGIN_DISPATCH_CANCELLED' },
    })
    expect(observedSignal?.aborted).toBe(true)
    harness.close()
  })
})

describe('one-line bootstrap', () => {
  it('writes exactly one validated terminal result line', async () => {
    const plugin = definePlugin({
      handlers: { 'test.health': (input) => ({ echoed: input }) },
    })
    const request = new PassThrough()
    const response = new PassThrough()
    const writes: string[] = []
    const result = await runPluginBootstrap(plugin, {
      stdin: invocationLine(makeInvocation({ input: { hello: 'world' } })),
      stdout: { write: (chunk) => (writes.push(chunk), true) },
      capabilityRequest: request,
      capabilityResponse: response,
    })
    expect(result.ok).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]!.endsWith('\n')).toBe(true)
    expect(writes[0]!.slice(0, -1)).not.toContain('\n')
    expect(JSON.parse(writes[0]!)).toEqual(result)
  })

  it('rejects missing termination, multiple lines, and invalid UTF-8 without output', async () => {
    const plugin = definePlugin({ handlers: { 'test.health': () => null } })
    const invalidInputs = [
      (async function* () {
        yield Buffer.from('{}')
      })(),
      (async function* () {
        yield Buffer.from('{}\n{}\n')
      })(),
      (async function* () {
        yield Buffer.from([0xff, 0x0a])
      })(),
    ]
    for (const stdin of invalidInputs) {
      const writes: string[] = []
      await expect(
        runPluginBootstrap(plugin, {
          stdin,
          stdout: { write: (chunk) => (writes.push(chunk), true) },
          capabilityRequest: new PassThrough(),
          capabilityResponse: new PassThrough(),
        })
      ).rejects.toBeDefined()
      expect(writes).toEqual([])
    }
  })

  it('normalizes a malformed SDK error code and still writes one terminal result', async () => {
    const plugin = definePlugin({
      handlers: {
        'test.health': () => {
          throw new PluginSdkError('NOT_A_PLUGIN_CODE' as never, 'safe plugin failure')
        },
      },
    })
    const writes: string[] = []
    const result = await runPluginBootstrap(plugin, {
      stdin: invocationLine(makeInvocation()),
      stdout: { write: (chunk) => (writes.push(chunk), true) },
      capabilityRequest: new PassThrough(),
      capabilityResponse: new PassThrough(),
    })

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'PLUGIN_RUNNER_CRASH', message: 'safe plugin failure' },
    })
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0]!)).toEqual(result)
  })
})
