import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  BoundedCapabilityOpaqueJsonSchema,
  CAPABILITY_METHOD_PERMISSION_V1,
  CAPABILITY_RPC_V1_PARAMS_SCHEMAS,
  CAPABILITY_RPC_V1_RESULT_SCHEMAS,
  CAPABILITY_SECRET_REFERENCE_POSITIONS_V1,
  CapabilityMethodSchema,
  CapabilityRpcRequestSchema,
  CapabilityRpcRequestV1Schema,
  MAX_CAPABILITY_OPAQUE_JSON_BYTES,
  NetworkAuthorizationV1Schema,
  SecretHandleIdV1Schema,
  SecretReferenceV1Schema,
  getCapabilityMethodPermissionV1,
  secretReferenceV1MatchesContextShape,
  validateCapabilityRpcResponseV1,
  type CapabilityMethodV1,
  type CapabilityRpcParamsV1For,
  type CapabilityRpcRequestV1,
  type CapabilityRpcRequestV1For,
  type CapabilityRpcResultV1For,
  type SecretReferenceV1,
} from './capability-rpc'
import {
  PLUGIN_BUNDLE_SIGNATURE_PAYLOAD_VERSION_VALUES,
  PLUGIN_CAPABILITY_RPC_VERSION_VALUES,
  PLUGIN_CONTRACT_VERSION_VALUES,
  PLUGIN_EVENT_SPECVERSION_VALUES,
  PLUGIN_RUNTIME_API_VERSION_VALUES,
  PLUGIN_RUNTIME_VERSION_SET_V1,
  PLUGIN_TRIGGER_INPUT_VERSION_VALUES,
  PluginRuntimeVersionSetV1Schema,
  decidePluginRuntimeCompatibility,
} from './compatibility'
import {
  MAX_EVENT_FILTER_CLAUSES,
  PluginEventFilterV1Schema,
  canonicalizePluginEventFilterV1,
  matchesPluginEventFilterV1,
  sha256PluginEventFilterV1,
} from './event-filter'
import { PluginEventEnvelopeSchema } from './events'
import {
  CoreEventTriggerInputV1Schema,
  MAX_WEBHOOK_HEADER_COUNT,
  PluginTriggerInputV1Schema,
  ScheduleTriggerInputV1Schema,
  WebhookTriggerInputV1Schema,
} from './triggers'

const UUIDS = {
  event: '00000000-0000-4000-8000-000000000001',
  tenant: '00000000-0000-4000-8000-000000000002',
  correlation: '00000000-0000-4000-8000-000000000003',
  subscription: '00000000-0000-4000-8000-000000000004',
  request: '00000000-0000-4000-8000-000000000005',
  endpoint: '00000000-0000-4000-8000-000000000006',
  schedule: '00000000-0000-4000-8000-000000000007',
  installation: '00000000-0000-4000-8000-000000000008',
  attempt: '00000000-0000-4000-8000-000000000009',
} as const

const SHA_A = 'a'.repeat(64)

const runtimeFixture = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(__dirname, '../fixtures/runtime', name), 'utf8')) as unknown

const secretReferenceFixture = SecretReferenceV1Schema.parse(
  runtimeFixture('secret-reference-v1.valid.json')
)

const event = PluginEventEnvelopeSchema.parse({
  specversion: '1.0',
  id: UUIDS.event,
  type: 'core.task.created.v1',
  source: 'sara-core/tasks',
  time: '2026-08-14T10:00:00.000Z',
  tenant_id: UUIDS.tenant,
  subject: 'task_123',
  correlation_id: UUIDS.correlation,
  causation_id: null,
  producer: { id: 'core-outbox', sequence: 42 },
  data: { status: 'open', priority: 3, title: 'Prepare launch' },
  meta: { region: 'eu' },
})

const request = (method: CapabilityMethodV1, params: unknown) => ({
  v: 1,
  id: `rpc_${method.replace(/\./g, '_').padEnd(8, '_')}`,
  method,
  params,
})

const compileTimeRequestNarrowing = (value: CapabilityRpcRequestV1): unknown => {
  switch (value.method) {
    case 'runtime.log.v1':
      return value.params.level
    case 'storage.query.v1':
      return value.params.sql
    case 'storage.transaction.v1':
      return value.params.statements
    case 'secrets.get.v1':
      return value.params.key
    case 'network.fetch.v1':
      return value.params.url
    case 'events.emit.v1':
      return value.params.type
    case 'core.tasks.read.v1':
    case 'core.tasks.command.v1':
    case 'core.notifications.create.v1':
    case 'core.entities.open_link.v1':
    case 'core.ai.generate.v1':
      return value.params.input
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

describe('exact runtime compatibility v1', () => {
  it('accepts only the complete exact v1 version set', () => {
    expect(PluginRuntimeVersionSetV1Schema.parse(PLUGIN_RUNTIME_VERSION_SET_V1)).toEqual(
      PLUGIN_RUNTIME_VERSION_SET_V1
    )
    expect(decidePluginRuntimeCompatibility(PLUGIN_RUNTIME_VERSION_SET_V1)).toEqual({
      compatible: true,
      versions: PLUGIN_RUNTIME_VERSION_SET_V1,
    })
  })

  it('rejects every unknown version at its exact compatibility dimension', () => {
    for (const dimension of Object.keys(PLUGIN_RUNTIME_VERSION_SET_V1) as Array<
      keyof typeof PLUGIN_RUNTIME_VERSION_SET_V1
    >) {
      const offered = dimension === 'event_specversion' ? '2.0' : 2
      expect(
        decidePluginRuntimeCompatibility({
          ...PLUGIN_RUNTIME_VERSION_SET_V1,
          [dimension]: offered,
        })
      ).toMatchObject({
        compatible: false,
        code: 'PLUGIN_PROTOCOL_UNSUPPORTED',
        reason: 'unsupported_version',
        dimension,
        offered,
      })
    }
  })

  it('rejects coercion, missing fields, and unknown fields as malformed sets', () => {
    for (const candidate of [
      { ...PLUGIN_RUNTIME_VERSION_SET_V1, runtime_api_version: '1' },
      { ...PLUGIN_RUNTIME_VERSION_SET_V1, runtime_api_version: undefined },
      { ...PLUGIN_RUNTIME_VERSION_SET_V1, optional_feature: true },
      null,
    ]) {
      expect(decidePluginRuntimeCompatibility(candidate)).toMatchObject({
        compatible: false,
        reason: 'malformed_version_set',
        dimension: null,
      })
    }
  })

  it('freezes every shared version alias and returns fresh immutable selections', () => {
    const versionArrays = [
      PLUGIN_CONTRACT_VERSION_VALUES,
      PLUGIN_RUNTIME_API_VERSION_VALUES,
      PLUGIN_CAPABILITY_RPC_VERSION_VALUES,
      PLUGIN_EVENT_SPECVERSION_VALUES,
      PLUGIN_TRIGGER_INPUT_VERSION_VALUES,
      PLUGIN_BUNDLE_SIGNATURE_PAYLOAD_VERSION_VALUES,
    ]
    for (const values of versionArrays) {
      expect(Object.isFrozen(values)).toBe(true)
      expect(() => (values as unknown as Array<string | number>).push(2)).toThrow(TypeError)
    }

    const first = decidePluginRuntimeCompatibility(PLUGIN_RUNTIME_VERSION_SET_V1)
    const second = decidePluginRuntimeCompatibility(PLUGIN_RUNTIME_VERSION_SET_V1)
    if (!first.compatible || !second.compatible) throw new Error('Expected compatible versions.')
    expect(first.versions).not.toBe(second.versions)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.versions)).toBe(true)
    expect(() => {
      ;(first.versions as { runtime_api_version: number }).runtime_api_version = 2
    }).toThrow(TypeError)

    const unsupported = decidePluginRuntimeCompatibility({
      ...PLUGIN_RUNTIME_VERSION_SET_V1,
      runtime_api_version: 2,
    })
    if (unsupported.compatible) throw new Error('Expected unsupported versions.')
    expect(Object.isFrozen(unsupported)).toBe(true)
    expect(Object.isFrozen(unsupported.supported)).toBe(true)
  })
})

describe('strict capability RPC v1 contracts', () => {
  it('defines one explicit permission decision for every method', () => {
    expect(Object.keys(CAPABILITY_METHOD_PERMISSION_V1).sort()).toEqual(
      [...CapabilityMethodSchema.options].sort()
    )
    expect(CAPABILITY_METHOD_PERMISSION_V1).toEqual({
      'runtime.log.v1': null,
      'storage.query.v1': 'storage.query',
      'storage.transaction.v1': 'storage.transaction',
      'secrets.get.v1': 'secrets.get',
      'network.fetch.v1': 'network.fetch',
      'events.emit.v1': 'events.emit',
      'core.tasks.read.v1': 'core.tasks.read',
      'core.tasks.command.v1': 'core.tasks.command',
      'core.notifications.create.v1': 'core.notifications.create',
      'core.entities.open_link.v1': 'core.entities.open_link',
      'core.ai.generate.v1': 'core.ai.generate',
    })
    expect(getCapabilityMethodPermissionV1('secrets.get.v1')).toBe('secrets.get')
    expect(Object.keys(CAPABILITY_RPC_V1_PARAMS_SCHEMAS).sort()).toEqual(
      [...CapabilityMethodSchema.options].sort()
    )
    expect(Object.keys(CAPABILITY_RPC_V1_RESULT_SCHEMAS).sort()).toEqual(
      [...CapabilityMethodSchema.options].sort()
    )
    expect(Object.keys(CAPABILITY_SECRET_REFERENCE_POSITIONS_V1).sort()).toEqual(
      [...CapabilityMethodSchema.options].sort()
    )
    expect(CAPABILITY_SECRET_REFERENCE_POSITIONS_V1['network.fetch.v1']).toEqual([
      'params.authorization.secret_reference',
    ])
    for (const method of CapabilityMethodSchema.options) {
      expect(Object.isFrozen(CAPABILITY_SECRET_REFERENCE_POSITIONS_V1[method])).toBe(true)
      if (method !== 'network.fetch.v1') {
        expect(CAPABILITY_SECRET_REFERENCE_POSITIONS_V1[method]).toEqual([])
      }
    }
  })

  it('exports an exhaustively narrowed request, params, and result type surface', () => {
    const secretRequest = CapabilityRpcRequestV1Schema.parse(
      request('secrets.get.v1', { key: 'API_TOKEN' })
    )
    expect(compileTimeRequestNarrowing(secretRequest)).toBe('API_TOKEN')
    if (secretRequest.method !== 'secrets.get.v1') throw new Error('Unexpected method.')
    expectTypeOf(secretRequest).toEqualTypeOf<CapabilityRpcRequestV1For<'secrets.get.v1'>>()
    expectTypeOf(secretRequest.params).toEqualTypeOf<CapabilityRpcParamsV1For<'secrets.get.v1'>>()

    const queryResult = {
      rows: [{ value: 1 }],
      row_count: 1,
      truncated: false,
    } satisfies CapabilityRpcResultV1For<'storage.query.v1'>
    expectTypeOf(queryResult).toMatchTypeOf<CapabilityRpcResultV1For<'storage.query.v1'>>()

    const secretResult = secretReferenceFixture satisfies CapabilityRpcResultV1For<'secrets.get.v1'>
    expectTypeOf(secretResult).toEqualTypeOf<SecretReferenceV1>()
  })

  it('models secret results only as canonical opaque per-attempt references', () => {
    expect(SecretReferenceV1Schema.safeParse(secretReferenceFixture).success).toBe(true)
    expect(Object.isFrozen(SecretReferenceV1Schema.parse(secretReferenceFixture))).toBe(true)
    expect(
      SecretReferenceV1Schema.safeParse(
        runtimeFixture('secret-reference-v1.invalid-plaintext.json')
      ).success
    ).toBe(false)
    for (const candidate of [
      { value: 'plaintext' },
      { ...secretReferenceFixture, value: 'plaintext' },
      { ...secretReferenceFixture, handle_id: 'sr1_short' },
      {
        ...secretReferenceFixture,
        handle_id: 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQB',
      },
      { ...secretReferenceFixture, reference_version: 2 },
      { ...secretReferenceFixture, kind: 'secret_value' },
      { ...secretReferenceFixture, permission_epoch: -1 },
    ]) {
      expect(SecretReferenceV1Schema.safeParse(candidate).success).toBe(false)
    }
    expect(SecretHandleIdV1Schema.safeParse(secretReferenceFixture.handle_id).success).toBe(true)
  })

  it('compares reference context shape without claiming issuance authority', () => {
    const expected = {
      tenant_id: UUIDS.tenant,
      installation_id: UUIDS.installation,
      attempt_id: UUIDS.attempt,
      permission_epoch: 3,
    }
    expect(secretReferenceV1MatchesContextShape(secretReferenceFixture, expected)).toBe(true)

    const syntacticallyValidForgery = {
      ...secretReferenceFixture,
      handle_id: 'sr1_AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI',
    }
    expect(SecretReferenceV1Schema.safeParse(syntacticallyValidForgery).success).toBe(true)
    // Context matching is intentionally non-authoritative: only a broker-private nominal registry
    // can distinguish this syntactically valid, same-context forgery from an issued reference.
    expect(secretReferenceV1MatchesContextShape(syntacticallyValidForgery, expected)).toBe(true)
    for (const context of [
      { ...expected, tenant_id: UUIDS.event },
      { ...expected, installation_id: UUIDS.event },
      { ...expected, attempt_id: UUIDS.event },
      { ...expected, permission_epoch: 4 },
    ]) {
      expect(secretReferenceV1MatchesContextShape(secretReferenceFixture, context)).toBe(false)
    }
    expect(secretReferenceV1MatchesContextShape({ value: 'plaintext' }, expected)).toBe(false)
    expect(secretReferenceV1MatchesContextShape(secretReferenceFixture, null)).toBe(false)
  })

  it('allows secret references only as the reviewed network Bearer credential', () => {
    const authorization = {
      scheme: 'bearer',
      secret_reference: secretReferenceFixture,
    }
    expect(NetworkAuthorizationV1Schema.safeParse(authorization).success).toBe(true)
    expect(
      CapabilityRpcRequestV1Schema.safeParse(
        request('network.fetch.v1', {
          url: 'https://api.example.test/items',
          headers: { accept: 'application/json' },
          authorization,
        })
      ).success
    ).toBe(true)

    const handle = secretReferenceFixture.handle_id
    const forbiddenRequests = [
      request('runtime.log.v1', { level: 'info', message: `handle=${handle}` }),
      request('runtime.log.v1', {
        level: 'info',
        message: 'metadata',
        metadata: { reference: secretReferenceFixture },
      }),
      request('storage.query.v1', { sql: 'select $1', parameters: [secretReferenceFixture] }),
      request('storage.query.v1', { sql: 'select $1', parameters: [handle] }),
      request('storage.transaction.v1', {
        statements: [{ sql: 'select $1', parameters: [handle] }],
      }),
      request('events.emit.v1', {
        type: 'plugin.hello-plugin.item-created.v1',
        subject: handle,
        data: {},
      }),
      request('events.emit.v1', {
        type: 'plugin.hello-plugin.item-created.v1',
        data: { reference: secretReferenceFixture },
      }),
      request('network.fetch.v1', {
        url: 'https://api.example.test/items',
        headers: { authorization: `Bearer ${handle}` },
      }),
      request('network.fetch.v1', {
        url: 'https://api.example.test/items',
        headers: { 'x-secret-handle': handle },
      }),
      request('network.fetch.v1', {
        url: 'https://api.example.test/items',
        authorization: { ...authorization, extra: true },
      }),
      ...[
        'core.tasks.read.v1',
        'core.tasks.command.v1',
        'core.notifications.create.v1',
        'core.entities.open_link.v1',
        'core.ai.generate.v1',
      ].map((method) =>
        request(method as CapabilityMethodV1, { input: { reference: secretReferenceFixture } })
      ),
    ]
    for (const candidate of forbiddenRequests) {
      expect(CapabilityRpcRequestV1Schema.safeParse(candidate).success, candidate.method).toBe(
        false
      )
    }

    const percentEncodedHandle = [...Buffer.from(handle, 'utf8')]
      .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
      .join('')
    const base64EncodedHandle = Buffer.from(handle, 'utf8').toString('base64')
    for (const ordinaryData of [percentEncodedHandle, base64EncodedHandle]) {
      expect(
        CapabilityRpcRequestV1Schema.safeParse(
          request('runtime.log.v1', { level: 'info', message: ordinaryData })
        ).success
      ).toBe(true)
      expect(
        CapabilityRpcRequestV1Schema.safeParse(
          request('core.tasks.read.v1', { input: { opaque_value: ordinaryData } })
        ).success
      ).toBe(true)
    }
  })

  it('accepts a behaviorally representative request for every method', () => {
    const requests = [
      request('runtime.log.v1', { level: 'info', message: 'started', metadata: { attempt: 1 } }),
      request('storage.query.v1', {
        sql: 'select value from plugin_state where key = $1',
        parameters: ['key'],
        max_rows: 10,
      }),
      request('storage.transaction.v1', {
        statements: [
          { sql: 'update plugin_state set value = $1 where key = $2', parameters: [1, 'key'] },
        ],
      }),
      request('secrets.get.v1', { key: 'API_TOKEN' }),
      request('network.fetch.v1', {
        url: 'https://api.example.test/v1/items',
        method: 'GET',
        max_response_bytes: 4096,
      }),
      request('events.emit.v1', {
        type: 'plugin.hello-plugin.item-created.v1',
        subject: 'item_123',
        data: { status: 'created' },
      }),
      request('core.tasks.read.v1', { input: { task_id: 'task_123' } }),
      request('core.tasks.command.v1', { input: { command: 'complete', task_id: 'task_123' } }),
      request('core.notifications.create.v1', { input: { title: 'Done' } }),
      request('core.entities.open_link.v1', { input: { entity_type: 'task', id: 'task_123' } }),
      request('core.ai.generate.v1', { input: { prompt: 'Summarize' } }),
    ]
    expect(requests).toHaveLength(CapabilityMethodSchema.options.length)
    for (const candidate of requests) {
      expect(
        CapabilityRpcRequestV1Schema.safeParse(candidate).success,
        JSON.stringify(candidate)
      ).toBe(true)
    }
  })

  it('rejects unknown methods, top-level extras, parameter extras, and method-shape confusion', () => {
    const valid = request('secrets.get.v1', { key: 'API_TOKEN' })
    for (const candidate of [
      { ...valid, method: 'secrets.list.v1' },
      { ...valid, unsigned_extra: true },
      { ...valid, params: { key: 'API_TOKEN', path: '/tmp' } },
      { ...valid, params: { sql: 'select 1' } },
      { ...valid, v: 2 },
      request('network.fetch.v1', { url: 'not a valid URI' }),
      request('network.fetch.v1', { url: 'https://example.test', body_base64: 'not-base64' }),
    ]) {
      expect(CapabilityRpcRequestV1Schema.safeParse(candidate).success).toBe(false)
    }
  })

  it('accepts only plugin event intent and rejects child-supplied envelope authority', () => {
    expect(
      CapabilityRpcRequestV1Schema.safeParse(
        request('events.emit.v1', {
          type: 'plugin.hello-plugin.item-created.v1',
          subject: 'item_123',
          data: { status: 'created' },
        })
      ).success
    ).toBe(true)
    for (const params of [
      { event },
      { type: 'core.task.created.v1', data: {} },
      { type: 'plugin.hello-plugin.item-created.v1', data: {}, tenant_id: UUIDS.tenant },
      { type: 'plugin.hello-plugin.item-created.v1', data: {}, source: 'spoofed' },
      { type: 'plugin.hello-plugin.item-created.v1', data: {}, producer: { id: 'spoofed' } },
      { type: 'plugin.hello-plugin.item-created.v1', data: {}, id: UUIDS.event },
      {
        type: 'plugin.hello-plugin.item-created.v1',
        data: {},
        time: '2026-08-14T10:00:00.000Z',
      },
    ]) {
      expect(
        CapabilityRpcRequestV1Schema.safeParse(request('events.emit.v1', params)).success
      ).toBe(false)
    }
  })

  it('bounds opaque core JSON by bytes, depth, nodes, and finite JSON values', () => {
    expect(BoundedCapabilityOpaqueJsonSchema.safeParse({ ok: true }).success).toBe(true)
    expect(
      BoundedCapabilityOpaqueJsonSchema.safeParse('x'.repeat(MAX_CAPABILITY_OPAQUE_JSON_BYTES))
        .success
    ).toBe(false)
    let deep: unknown = 'leaf'
    for (let index = 0; index < 18; index += 1) deep = { child: deep }
    expect(BoundedCapabilityOpaqueJsonSchema.safeParse(deep).success).toBe(false)
    expect(
      BoundedCapabilityOpaqueJsonSchema.safeParse(Array.from({ length: 4097 }, () => null)).success
    ).toBe(false)
    expect(
      BoundedCapabilityOpaqueJsonSchema.safeParse({ value: Number.POSITIVE_INFINITY }).success
    ).toBe(false)
  })

  it('enforces exhaustive request-correlated success semantics for every method', () => {
    const id = 'rpc_response01'
    const success = (candidateRequest: unknown, result: unknown): boolean =>
      validateCapabilityRpcResponseV1(candidateRequest, { v: 1, id, ok: true, result }).success
    const positives: readonly [unknown, unknown][] = [
      [{ ...request('runtime.log.v1', { level: 'info', message: 'ok' }), id }, null],
      [
        { ...request('storage.query.v1', { sql: 'select 1', max_rows: 2 }), id },
        { rows: [{ id: 1 }, { id: 2 }], row_count: 2, truncated: true },
      ],
      [
        {
          ...request('storage.transaction.v1', {
            statements: [
              { sql: 'select 1', max_rows: 1 },
              { sql: 'select 2', max_rows: 2 },
            ],
          }),
          id,
        },
        {
          statements: [
            { rows: [{ id: 1 }], row_count: 1, truncated: true },
            { rows: [], row_count: 0, truncated: false },
          ],
        },
      ],
      [{ ...request('secrets.get.v1', { key: 'API_TOKEN' }), id }, secretReferenceFixture],
      [
        {
          ...request('network.fetch.v1', {
            url: 'https://example.test',
            max_response_bytes: 3,
          }),
          id,
        },
        {
          status: 200,
          headers: { 'content-type': ['text/plain'] },
          body_base64: Buffer.from('abc').toString('base64'),
          truncated: true,
        },
      ],
      [
        {
          ...request('events.emit.v1', {
            type: 'plugin.hello-plugin.item-created.v1',
            data: { status: 'created' },
          }),
          id,
        },
        { event_id: UUIDS.event, accepted: true, accepted_at: '2026-08-14T10:00:01.000Z' },
      ],
      [{ ...request('core.tasks.read.v1', { input: {} }), id }, { ok: true }],
      [{ ...request('core.tasks.command.v1', { input: {} }), id }, { ok: true }],
      [{ ...request('core.notifications.create.v1', { input: {} }), id }, { ok: true }],
      [{ ...request('core.entities.open_link.v1', { input: {} }), id }, { ok: true }],
      [{ ...request('core.ai.generate.v1', { input: {} }), id }, { ok: true }],
    ]
    expect(positives).toHaveLength(CapabilityMethodSchema.options.length)
    for (const [candidateRequest, result] of positives)
      expect(success(candidateRequest, result)).toBe(true)

    const negatives: readonly [unknown, unknown][] = [
      [{ ...request('runtime.log.v1', { level: 'info', message: 'ok' }), id }, {}],
      [
        { ...request('storage.query.v1', { sql: 'select 1', max_rows: 1 }), id },
        { rows: [{ id: 1 }], row_count: 0, truncated: false },
      ],
      [
        {
          ...request('storage.transaction.v1', {
            statements: [{ sql: 'select 1' }, { sql: 'select 2' }],
          }),
          id,
        },
        { statements: [{ rows: [], row_count: 0, truncated: false }] },
      ],
      [{ ...request('secrets.get.v1', { key: 'API_TOKEN' }), id }, { value: 'secret' }],
      [
        {
          ...request('network.fetch.v1', {
            url: 'https://example.test',
            max_response_bytes: 3,
          }),
          id,
        },
        {
          status: 200,
          headers: {},
          body_base64: Buffer.from('abcd').toString('base64'),
          truncated: false,
        },
      ],
      [
        {
          ...request('events.emit.v1', {
            type: 'plugin.hello-plugin.item-created.v1',
            data: { status: 'created' },
          }),
          id,
        },
        { event_id: 'not-a-uuid', accepted: true, accepted_at: '2026-08-14T10:00:01.000Z' },
      ],
      [
        { ...request('core.tasks.read.v1', { input: {} }), id },
        { value: Number.POSITIVE_INFINITY },
      ],
      [
        { ...request('core.tasks.command.v1', { input: {} }), id },
        { value: Number.POSITIVE_INFINITY },
      ],
      [
        { ...request('core.notifications.create.v1', { input: {} }), id },
        { value: Number.POSITIVE_INFINITY },
      ],
      [
        { ...request('core.entities.open_link.v1', { input: {} }), id },
        { value: Number.POSITIVE_INFINITY },
      ],
      [
        { ...request('core.ai.generate.v1', { input: {} }), id },
        { value: Number.POSITIVE_INFINITY },
      ],
    ]
    expect(negatives).toHaveLength(CapabilityMethodSchema.options.length)
    for (const [candidateRequest, result] of negatives)
      expect(success(candidateRequest, result)).toBe(false)

    expect(
      success(
        { ...request('storage.query.v1', { sql: 'select 1', max_rows: 2 }), id },
        { rows: [{ id: 1 }], row_count: 1, truncated: true }
      )
    ).toBe(false)
    expect(
      success(
        { ...request('storage.query.v1', { sql: 'select 1', max_rows: 1 }), id },
        { rows: [{ id: 1 }, { id: 2 }], row_count: 2, truncated: false }
      )
    ).toBe(false)
    expect(
      success(
        {
          ...request('storage.transaction.v1', {
            statements: [{ sql: 'select 1', max_rows: 1 }],
          }),
          id,
        },
        {
          statements: [{ rows: [{ id: 1 }, { id: 2 }], row_count: 2, truncated: false }],
        }
      )
    ).toBe(false)
    expect(
      success(
        {
          ...request('network.fetch.v1', {
            url: 'https://example.test',
            max_response_bytes: 3,
          }),
          id,
        },
        {
          status: 200,
          headers: {},
          body_base64: Buffer.from('ab').toString('base64'),
          truncated: true,
        }
      )
    ).toBe(false)
    expect(
      success(
        { ...request('secrets.get.v1', { key: 'API_TOKEN' }), id },
        { ...secretReferenceFixture, issued_for_rpc_id: 'rpc_different1' }
      )
    ).toBe(false)
    expect(
      success(
        { ...request('storage.query.v1', { sql: 'select value', max_rows: 1 }), id },
        {
          rows: [{ value: secretReferenceFixture.handle_id }],
          row_count: 1,
          truncated: true,
        }
      )
    ).toBe(false)
  })

  it('keeps correlated failure envelopes uniform and rejects mismatched response ids', () => {
    const id = 'rpc_response01'
    const secretRequest = { ...request('secrets.get.v1', { key: 'API_TOKEN' }), id }
    expect(
      validateCapabilityRpcResponseV1(secretRequest, {
        v: 1,
        id,
        ok: false,
        error: { code: 'PLUGIN_CAPABILITY_DENIED', message: 'denied', retryable: false },
      }).success
    ).toBe(true)
    expect(
      validateCapabilityRpcResponseV1(secretRequest, {
        v: 1,
        id: 'rpc_other001',
        ok: true,
        result: { rows: [], row_count: 0, truncated: false },
      }).success
    ).toBe(false)
  })

  it('preserves the legacy permissive request export until SDK and runner cutover', () => {
    const legacy = request('storage.query.v1', {})
    expect(CapabilityRpcRequestSchema.safeParse(legacy).success).toBe(true)
    expect(CapabilityRpcRequestV1Schema.safeParse(legacy).success).toBe(false)
  })
})

describe('bounded nonrecursive event filters', () => {
  const filter = {
    filter_version: 1,
    match: 'all',
    clauses: [
      { op: 'eq', path: 'type', value: 'core.task.created.v1' },
      { op: 'in', path: 'data.priority', values: [2, 3, 4] },
      { op: 'prefix', path: 'data.title', value: 'Prepare' },
      { op: 'neq', path: 'data.status', value: 'closed' },
      { op: 'exists', path: 'meta.region' },
    ],
  } as const

  it('evaluates every v1 operator as a bounded conjunction', () => {
    expect(PluginEventFilterV1Schema.safeParse(filter).success).toBe(true)
    expect(matchesPluginEventFilterV1(filter, event)).toBe(true)
    expect(
      matchesPluginEventFilterV1(
        { ...filter, clauses: [{ op: 'eq', path: 'data.status', value: 'closed' }] },
        event
      )
    ).toBe(false)
    expect(
      matchesPluginEventFilterV1(
        { ...filter, clauses: [{ op: 'neq', path: 'data.missing', value: 'closed' }] },
        event
      )
    ).toBe(false)
  })

  it('normalizes clause order for a stable semantic hash', () => {
    const reversed = { ...filter, clauses: [...filter.clauses].reverse() }
    expect(sha256PluginEventFilterV1(reversed)).toBe(sha256PluginEventFilterV1(filter))
    expect(canonicalizePluginEventFilterV1(reversed)).toBe(canonicalizePluginEventFilterV1(filter))
    expect(
      sha256PluginEventFilterV1({
        ...filter,
        clauses: [{ op: 'eq', path: 'data.status', value: 'closed' }],
      })
    ).not.toBe(sha256PluginEventFilterV1(filter))
  })

  it('rejects recursion, unsafe paths, duplicates, and every configured limit overflow', () => {
    const clause = { op: 'exists', path: 'data.status' } as const
    for (const candidate of [
      { filter_version: 1, match: 'any', clauses: [clause] },
      { filter_version: 1, match: 'all', clauses: [clause], any: [clause] },
      { filter_version: 1, match: 'all', clauses: [{ ...clause, path: 'data.__proto__.x' }] },
      { filter_version: 1, match: 'all', clauses: [clause, clause] },
      {
        filter_version: 1,
        match: 'all',
        clauses: Array.from({ length: MAX_EVENT_FILTER_CLAUSES + 1 }, (_, index) => ({
          op: 'eq',
          path: 'data.priority',
          value: index,
        })),
      },
      {
        filter_version: 1,
        match: 'all',
        clauses: [{ op: 'prefix', path: 'data.title', value: 'ü'.repeat(200) }],
      },
    ]) {
      expect(PluginEventFilterV1Schema.safeParse(candidate).success).toBe(false)
    }
    expect(matchesPluginEventFilterV1(filter, { ...event, specversion: '2.0' })).toBe(false)
  })
})

describe('typed trigger inputs v1', () => {
  const body = Buffer.from('{"hello":"world"}', 'utf8')
  const webhook = {
    trigger_input_version: 1,
    invocation_type: 'webhook',
    webhook_request_id: UUIDS.request,
    endpoint_id: UUIDS.endpoint,
    received_at: '2026-08-14T10:00:00.000Z',
    method: 'POST',
    path: '/hooks/items',
    query: { source: ['fixture'] },
    headers: { 'content-type': ['application/json'] },
    body: {
      encoding: 'base64',
      data: body.toString('base64'),
      byte_length: body.byteLength,
      sha256: createHash('sha256').update(body).digest('hex'),
    },
    authentication: {
      profile: 'hmac_sha256',
      verified: true,
      credential_id: 'webhook-credential',
      key_id: 'webhook-key',
    },
  } as const

  const coreEvent = {
    trigger_input_version: 1,
    invocation_type: 'core_event',
    subscription_id: UUIDS.subscription,
    event_pattern: 'core.task.*',
    event_filter_sha256: SHA_A,
    replay: false,
    delivered_at: '2026-08-14T10:00:01.000Z',
    event,
  } as const

  const schedule = {
    trigger_input_version: 1,
    invocation_type: 'schedule',
    schedule_id: UUIDS.schedule,
    schedule_key: 'nightly.reconcile',
    scheduled_for: '2026-08-14T10:00:00.000Z',
    triggered_at: '2026-08-14T10:00:01.000Z',
    timezone: 'Europe/Berlin',
    misfire_policy: 'run_once',
    misfire: false,
    concurrency_policy: 'forbid',
  } as const

  it('accepts core_event, webhook, and schedule inputs under one discriminated union', () => {
    expect(CoreEventTriggerInputV1Schema.safeParse(coreEvent).success).toBe(true)
    expect(WebhookTriggerInputV1Schema.safeParse(webhook).success).toBe(true)
    expect(ScheduleTriggerInputV1Schema.safeParse(schedule).success).toBe(true)
    for (const candidate of [coreEvent, webhook, schedule]) {
      expect(PluginTriggerInputV1Schema.safeParse(candidate).success).toBe(true)
    }
  })

  it('rejects version/discriminant confusion and unknown trigger fields', () => {
    for (const candidate of [
      { ...coreEvent, trigger_input_version: 2 },
      { ...coreEvent, invocation_type: 'webhook' },
      { ...schedule, unsigned_extra: true },
      { ...schedule, timezone: '../Berlin' },
      { ...schedule, triggered_at: '2026-08-14T09:59:59.000Z' },
    ]) {
      expect(PluginTriggerInputV1Schema.safeParse(candidate).success).toBe(false)
    }
  })

  it('binds webhook body length/hash and never admits raw authentication material', () => {
    for (const candidate of [
      { ...webhook, body: { ...webhook.body, sha256: SHA_A } },
      { ...webhook, body: { ...webhook.body, byte_length: body.byteLength + 1 } },
      { ...webhook, body: { ...webhook.body, data: `${webhook.body.data}=` } },
      {
        ...webhook,
        authentication: { ...webhook.authentication, secret: 'must-not-cross-boundary' },
      },
      { ...webhook, headers: { authorization: ['Bearer secret'] } },
      {
        ...webhook,
        headers: Object.fromEntries(
          Array.from({ length: MAX_WEBHOOK_HEADER_COUNT + 1 }, (_, index) => [`x-${index}`, ['v']])
        ),
      },
    ]) {
      expect(WebhookTriggerInputV1Schema.safeParse(candidate).success).toBe(false)
    }
  })
})
