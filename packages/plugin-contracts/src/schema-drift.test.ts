import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { format as formatPrettier, resolveConfig as resolvePrettierConfig } from 'prettier'
import { describe, expect, it } from 'vitest'
import {
  generateJsonSchemas,
  JSON_SCHEMA_ARTIFACTS,
  serializeGeneratedJsonSchema,
} from './json-schema'
import {
  BundleContentTreeV1Schema,
  DetachedBundleSignatureV1Schema,
  sha256BundleSignaturePayloadV1,
} from './bundle-integrity'
import {
  CapabilityRpcRequestV1Schema,
  CapabilityRpcResponseSchema,
  SecretReferenceV1Schema,
  validateCapabilityRpcResponseV1,
} from './capability-rpc'
import { PLUGIN_RUNTIME_VERSION_SET_V1, PluginRuntimeVersionSetV1Schema } from './compatibility'
import { PluginEventFilterV1Schema } from './event-filter'
import {
  PLUGIN_MANIFEST_SEMANTIC_RULES,
  CoreReleaseVerificationAttestationSchema,
  PluginManifestSchema,
  PluginManifestStructuralSchema,
  StructurallyReleaseEligibleSchema,
  sha256CoreReleaseVerificationAttestationV1,
  validatePluginManifestForActivation,
} from './manifest'
import { RunnerLaunchAuthorizationSchema } from './runtime'
import { PluginTriggerInputV1Schema } from './triggers'

const createAjv = (): Ajv2020 => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, validateSchema: true })
  addFormats(ajv)
  ajv.addKeyword({
    keyword: 'x-sara-semantic-validator',
    schemaType: 'object',
    valid: true,
  })
  return ajv
}

describe('@sara/plugin-contracts checked-in JSON schemas', () => {
  it('deep-compares every checked artifact to deterministic in-memory Zod generation', () => {
    const generated = generateJsonSchemas()
    expect(Object.keys(generated).sort()).toEqual(
      JSON_SCHEMA_ARTIFACTS.map(({ filename }) => filename).sort()
    )

    for (const artifact of JSON_SCHEMA_ARTIFACTS) {
      const checked = JSON.parse(
        readFileSync(resolve(__dirname, '../schemas', artifact.filename), 'utf8')
      ) as unknown
      expect(checked).toEqual(generated[artifact.filename])
      expect(checked).toMatchObject({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: artifact.id,
        title: artifact.title,
      })
    }
    expect(generated['plugin-manifest.schema.json']).toMatchObject({
      $comment: expect.stringContaining('Structural validation only'),
      'x-sara-semantic-validator': {
        package: '@sara/plugin-contracts',
        export: 'validatePluginManifestForActivation',
        required_for_activation: true,
        rule_ids: Object.values(PLUGIN_MANIFEST_SEMANTIC_RULES),
      },
    })
  })

  /*
   * PLAT-002.implement: "Generierte JSON-Schemas bleiben deterministisch/paritätisch". The
   * deep-compare above ignores key order and formatting, so it cannot tell whether regenerating
   * reproduces the checked-in files. These three checks close that: generation is byte-stable
   * across runs, every checked-in file is byte-identical to the generator output after the
   * repository formatter (which `schema:generate` applies and lint-staged would apply anyway), and
   * the schemas directory holds no artifact that the Zod source no longer owns.
   */
  it('generates byte-identical serialized schemas on repeated runs', () => {
    const first = generateJsonSchemas()
    const second = generateJsonSchemas()
    for (const artifact of JSON_SCHEMA_ARTIFACTS) {
      expect(serializeGeneratedJsonSchema(second[artifact.filename]), artifact.filename).toBe(
        serializeGeneratedJsonSchema(first[artifact.filename])
      )
    }
  })

  it('keeps every checked-in schema byte-identical to formatted regeneration', async () => {
    const generated = generateJsonSchemas()
    for (const artifact of JSON_SCHEMA_ARTIFACTS) {
      const path = resolve(__dirname, '../schemas', artifact.filename)
      const expected = await formatPrettier(
        serializeGeneratedJsonSchema(generated[artifact.filename]),
        {
          ...(await resolvePrettierConfig(path)),
          filepath: path,
        }
      )
      expect(readFileSync(path, 'utf8'), artifact.filename).toBe(expected)
    }
  })

  it('holds no checked-in schema file that no Zod artifact generates', () => {
    expect(
      readdirSync(resolve(__dirname, '../schemas'))
        .filter((name) => name.endsWith('.json'))
        .sort()
    ).toEqual(JSON_SCHEMA_ARTIFACTS.map(({ filename }) => filename).sort())
  })

  /*
   * PLAT-002.implement: "ungültige oder unbekannte Versionen scheitern". Every contract-version
   * property in every generated artifact must be closed (a `const` or finite `enum`), so no
   * consumer validating against the published JSON Schema can accept a version the Zod source
   * does not name. Software versions of a plugin or bridge are semver data, not contract versions,
   * and are the only exemptions.
   */
  it('closes every contract-version property in every generated artifact', () => {
    const SOFTWARE_VERSION_PROPERTIES = new Set(['version', 'plugin_version', 'bridge_version'])
    const isVersionProperty = (name: string): boolean =>
      name === 'v' || name === 'specversion' || name.endsWith('_version') || name === 'version'
    const found = new Set<string>()
    const open: string[] = []

    for (const [filename, document] of Object.entries(generateJsonSchemas())) {
      const defs = (document.$defs ?? {}) as Record<string, unknown>
      const deref = (schema: unknown): Record<string, unknown> => {
        let current = schema as Record<string, unknown>
        for (let hops = 0; typeof current?.$ref === 'string' && hops < 16; hops += 1) {
          const match = /^#\/\$defs\/(.+)$/u.exec(current.$ref as string)
          if (!match) throw new Error(`${filename}: unsupported $ref ${String(current.$ref)}`)
          current = defs[match[1]] as Record<string, unknown>
        }
        return current
      }
      const isClosed = (schema: unknown): boolean => {
        const resolved = deref(schema)
        if (resolved === undefined) return false
        if ('const' in resolved) return true
        if (Array.isArray(resolved.enum)) return resolved.enum.length > 0
        for (const key of ['anyOf', 'oneOf'] as const) {
          const branches = resolved[key]
          if (Array.isArray(branches)) return branches.length > 0 && branches.every(isClosed)
        }
        return false
      }
      const walk = (node: unknown, path: string): void => {
        if (Array.isArray(node)) {
          node.forEach((child, index) => walk(child, `${path}[${index}]`))
          return
        }
        if (node === null || typeof node !== 'object') return
        const record = node as Record<string, unknown>
        const properties = record.properties as Record<string, unknown> | undefined
        if (properties && typeof properties === 'object') {
          for (const [name, schema] of Object.entries(properties)) {
            if (!isVersionProperty(name) || SOFTWARE_VERSION_PROPERTIES.has(name)) continue
            found.add(name)
            if (!isClosed(schema)) open.push(`${filename}${path}.properties.${name}`)
          }
        }
        for (const [key, child] of Object.entries(record)) walk(child, `${path}.${key}`)
      }
      walk(document, '')
    }

    expect(open).toEqual([])
    // Both poles: the walk must actually see the contract versions it claims to close.
    expect([...found].sort()).toEqual(
      expect.arrayContaining([
        'api_version',
        'attestation_version',
        'bundle_signature_payload_version',
        'capability_rpc_version',
        'content_tree_version',
        'contracts_version',
        'filter_version',
        'protocol_version',
        'reference_version',
        'runtime_api_version',
        'schema_version',
        'signature_payload_version',
        'specversion',
        'trigger_input_version',
        'v',
      ])
    )
  })

  it('rejects unknown and coerced versions through the generated schemas and Zod alike', () => {
    const ajv = createAjv()
    const generated = generateJsonSchemas()
    const cases: Array<{
      filename: string
      zod: { safeParse(value: unknown): { success: boolean } }
      valid: Record<string, unknown>
      invalid: Array<Record<string, unknown>>
    }> = [
      {
        filename: 'plugin-runtime-versions-v1.schema.json',
        zod: PluginRuntimeVersionSetV1Schema,
        valid: { ...PLUGIN_RUNTIME_VERSION_SET_V1 },
        invalid: [
          { ...PLUGIN_RUNTIME_VERSION_SET_V1, contracts_version: 2 },
          { ...PLUGIN_RUNTIME_VERSION_SET_V1, contracts_version: 0 },
          { ...PLUGIN_RUNTIME_VERSION_SET_V1, contracts_version: '1' },
          { ...PLUGIN_RUNTIME_VERSION_SET_V1, event_specversion: '1' },
          { ...PLUGIN_RUNTIME_VERSION_SET_V1, event_specversion: 1 },
        ],
      },
      {
        filename: 'plugin-capability-rpc-response-v1.schema.json',
        zod: CapabilityRpcResponseSchema,
        valid: { v: 1, id: 'rpc_12345678', ok: true, result: {} },
        invalid: [
          { v: 2, id: 'rpc_12345678', ok: true, result: {} },
          { v: 0, id: 'rpc_12345678', ok: true, result: {} },
          { v: '1', id: 'rpc_12345678', ok: true, result: {} },
          { id: 'rpc_12345678', ok: true, result: {} },
        ],
      },
    ]

    for (const { filename, zod, valid, invalid } of cases) {
      const validate = ajv.compile(generated[filename] as object)
      expect(zod.safeParse(valid).success, filename).toBe(true)
      expect(validate(valid), `${filename} ${JSON.stringify(validate.errors)}`).toBe(true)
      for (const candidate of invalid) {
        expect(zod.safeParse(candidate).success, JSON.stringify(candidate)).toBe(false)
        expect(validate(candidate), JSON.stringify(candidate)).toBe(false)
      }
    }
  })

  it('compiles every generated artifact as Draft 2020-12 JSON Schema', () => {
    const ajv = createAjv()
    for (const [filename, schema] of Object.entries(generateJsonSchemas())) {
      expect(() => ajv.compile(schema as object), filename).not.toThrow()
    }
  })

  it('generates the complete host protocol union', () => {
    const hostSchema = JSON.stringify(generateJsonSchemas()['dev-host-protocol.schema.json'])
    for (const messageType of [
      'enrollment_request',
      'enrollment_response',
      'heartbeat',
      'event_batch',
      'event_batch_ack',
      'reconciliation_request',
      'reconciliation_response',
      'command',
      'command_result',
    ]) {
      expect(hostSchema).toContain(`"const":"${messageType}"`)
    }
    for (const status of ['accepted', 'running', 'succeeded', 'failed', 'rejected', 'expired']) {
      expect(hostSchema).toContain(`"${status}"`)
    }
  })

  it('keeps 1-based events and zero-capable cursors in the Draft 2020-12 host schema', () => {
    const validateHostMessage = createAjv().compile(
      generateJsonSchemas()['dev-host-protocol.schema.json'] as object
    )
    const hostId = '00000000-0000-4000-8000-000000000012'
    const correlationId = '00000000-0000-4000-8000-000000000001'
    const batchId = '00000000-0000-4000-8000-000000000009'
    const timestamp = '2026-08-14T10:00:00.000Z'
    const sha256 = 'a'.repeat(64)
    const signature = `${'A'.repeat(86)}==`
    const auth = (path: '/bridge/v1/events' | '/bridge/v1/reconcile') => ({
      protocol_version: 1,
      host_id: hostId,
      method: 'POST',
      path,
      timestamp_unix_ms: Date.parse(timestamp),
      nonce: 'host_nonce_1234567890',
      body_sha256: sha256,
      signature_algorithm: 'ed25519',
      key_id: 'host-key',
      signature,
    })
    const event = {
      schema_version: 1,
      event_id: 'event_0000000000000001',
      event_type: 'session.observed.v1',
      occurred_at: timestamp,
      producer: {
        host_id: hostId,
        producer_id: `host:${hostId}`,
        sequence: 1,
        bridge_version: '0.1.0',
      },
      project_key: 'sara',
      correlation_id: correlationId,
      data: {},
    }
    const eventBatch = {
      message_type: 'event_batch',
      batch_id: batchId,
      auth: auth('/bridge/v1/events'),
      host_id: hostId,
      sent_at: timestamp,
      events: [event],
    }
    expect(validateHostMessage(eventBatch), JSON.stringify(validateHostMessage.errors)).toBe(true)
    expect(
      validateHostMessage({
        ...eventBatch,
        events: [{ ...event, producer: { ...event.producer, sequence: 0 } }],
      })
    ).toBe(false)

    const initialAck = {
      message_type: 'event_batch_ack',
      batch_id: batchId,
      host_id: hostId,
      accepted: [],
      duplicates: [],
      rejected: [],
      highest_contiguous_sequence: 0,
      missing_sequences: [1],
      received_at: timestamp,
      signed_body_sha256: sha256,
      signature_algorithm: 'ed25519',
      key_id: 'core-key',
      signature,
    }
    expect(validateHostMessage(initialAck), JSON.stringify(validateHostMessage.errors)).toBe(true)
    expect(validateHostMessage({ ...initialAck, missing_sequences: [0] })).toBe(false)

    const initialReconciliationRequest = {
      message_type: 'reconciliation_request',
      auth: auth('/bridge/v1/reconcile'),
      reconciliation_id: correlationId,
      host_id: hostId,
      requested_at: timestamp,
      last_acknowledged_sequence: 0,
      next_local_sequence: 1,
      pending_event_ids: [],
      last_completed_command_id: null,
    }
    expect(
      validateHostMessage(initialReconciliationRequest),
      JSON.stringify(validateHostMessage.errors)
    ).toBe(true)

    const initialReconciliationResponse = {
      message_type: 'reconciliation_response',
      reconciliation_id: correlationId,
      host_id: hostId,
      reconciled_at: timestamp,
      authoritative_highest_contiguous_sequence: 0,
      resend_sequences: [1],
      stale_event_ids: [],
      provenance: {
        reconciler_instance_id: batchId,
        event_ledger_head_sha256: sha256,
        command_ledger_head_sha256: sha256,
      },
      signed_body_sha256: sha256,
      signature_algorithm: 'ed25519',
      key_id: 'core-key',
      signature,
    }
    expect(
      validateHostMessage(initialReconciliationResponse),
      JSON.stringify(validateHostMessage.errors)
    ).toBe(true)
    expect(validateHostMessage({ ...initialReconciliationResponse, resend_sequences: [0] })).toBe(
      false
    )
  })

  it('generates the exact 32-byte Ed25519 enrollment key contract', () => {
    const ajv = createAjv()
    const validateHostMessage = ajv.compile(
      generateJsonSchemas()['dev-host-protocol.schema.json'] as object
    )
    const request = {
      message_type: 'enrollment_request',
      protocol_version: 1,
      enrollment_token: 'enrollment-token-that-is-at-least-32-bytes',
      public_key_ed25519: `${'A'.repeat(43)}=`,
      host: {
        stable_key: 'host-stable-key',
        name: 'Development Host',
        hostname: 'dev.example.test',
        operating_system: 'linux',
        architecture: 'x64',
        bridge_version: '0.1.0',
        build_sha256: 'a'.repeat(64),
      },
    }
    expect(validateHostMessage(request), JSON.stringify(validateHostMessage.errors)).toBe(true)
    expect(validateHostMessage({ ...request, public_key_ed25519: `${'A'.repeat(86)}==` })).toBe(
      false
    )
  })

  it('validates every fixture manifest with both Zod and the generated JSON Schema', () => {
    const ajv = createAjv()
    const validateManifest = ajv.compile(
      generateJsonSchemas()['plugin-manifest.schema.json'] as object
    )
    const fixturesRoot = resolve(__dirname, '../../../test/fixtures/plugins')
    const manifests = readdirSync(fixturesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) =>
        JSON.parse(readFileSync(resolve(fixturesRoot, entry.name, 'manifest.json'), 'utf8'))
      )

    expect(manifests).toHaveLength(8)
    for (const manifest of manifests) {
      expect(PluginManifestStructuralSchema.safeParse(manifest).success).toBe(true)
      expect(PluginManifestSchema.safeParse(manifest).success).toBe(true)
      expect(validatePluginManifestForActivation(manifest).success).toBe(true)
      expect(validateManifest(manifest), JSON.stringify(validateManifest.errors)).toBe(true)
    }

    const unsafe = structuredClone(manifests[0])
    unsafe.backend.entrypoint = '../outside.mjs'
    expect(PluginManifestSchema.safeParse(unsafe).success).toBe(false)
    expect(validateManifest(unsafe)).toBe(false)
  })

  it('documents and proves structural/semantic parity boundaries', () => {
    const ajv = createAjv()
    const validateStructuralManifest = ajv.compile(
      generateJsonSchemas()['plugin-manifest.schema.json'] as object
    )
    const fixture = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../test/fixtures/plugins/hello-plugin/manifest.json'),
        'utf8'
      )
    ) as any
    const invalidDefaults = structuredClone(fixture)
    invalidDefaults.settings.defaults.enabled = 'yes'
    const danglingHook = structuredClone(fixture)
    danglingHook.hooks[0].handler = 'missing.handler'
    const wrongHookType = structuredClone(fixture)
    wrongHookType.handlers.push({
      key: 'api.ui',
      export: 'ui',
      invocation_types: ['ui_request'],
      idempotency: 'not_applicable',
    })
    wrongHookType.hooks[0].handler = 'api.ui'

    for (const [candidate, ruleId] of [
      [invalidDefaults, PLUGIN_MANIFEST_SEMANTIC_RULES.settingsDefaults],
      [danglingHook, PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences],
      [wrongHookType, PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences],
    ] as const) {
      expect(
        validateStructuralManifest(candidate),
        JSON.stringify(validateStructuralManifest.errors)
      ).toBe(true)
      expect(PluginManifestStructuralSchema.safeParse(candidate).success).toBe(true)
      expect(PluginManifestSchema.safeParse(candidate).success).toBe(false)
      expect(validatePluginManifestForActivation(candidate)).toMatchObject({
        success: false,
        phase: 'semantic',
        activation_eligible: false,
        semantic_rule_ids: expect.arrayContaining([ruleId]),
      })
    }
  })

  it('keeps Zod and generated Draft 2020-12 schemas in structural parity for PLAT-201', () => {
    const ajv = createAjv()
    const sha = 'a'.repeat(64)
    const signature = `${'A'.repeat(86)}==`
    const secretReference = {
      reference_version: 1,
      kind: 'secret_handle',
      handle_id: 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
      issued_for_rpc_id: 'rpc_schema01',
      tenant_id: '00000000-0000-4000-8000-000000000002',
      installation_id: '00000000-0000-4000-8000-000000000008',
      attempt_id: '00000000-0000-4000-8000-000000000009',
      permission_epoch: 3,
    } as const
    const event = {
      specversion: '1.0',
      id: '00000000-0000-4000-8000-000000000001',
      type: 'core.task.created.v1',
      source: 'sara-core/tasks',
      time: '2026-08-14T10:00:00.000Z',
      tenant_id: '00000000-0000-4000-8000-000000000002',
      correlation_id: '00000000-0000-4000-8000-000000000003',
      producer: { id: 'core-outbox', sequence: 1 },
      data: { status: 'open' },
    }
    const detachedSignaturePayload = {
      signature_payload_version: 1,
      signature_context: 'sara.plugin-bundle.v1',
      signature_algorithm: 'ed25519',
      key_id: 'publisher-key',
      plugin_slug: 'hello-plugin',
      plugin_version: '1.0.0',
      manifest_sha256: sha,
      content_tree_sha256: sha,
      bundle_sha256: sha,
      runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
    } as const
    const detachedSignature = {
      signature_format: 'sara.detached-ed25519.v1',
      payload: detachedSignaturePayload,
      payload_sha256: sha256BundleSignaturePayloadV1(detachedSignaturePayload),
      signature_base64: signature,
    } as const
    const releaseAttestation = {
      attestation_version: 1,
      attestation_type: 'sara.core.release-verification',
      attestation_id: '00000000-0000-4000-8000-000000000010',
      issuer: 'sara-core',
      issuer_instance_id: '00000000-0000-4000-8000-000000000011',
      release_id: '00000000-0000-4000-8000-000000000012',
      plugin_id: '00000000-0000-4000-8000-000000000013',
      plugin_version_id: '00000000-0000-4000-8000-000000000014',
      plugin_slug: 'hello-plugin',
      plugin_version: '1.0.0',
      bundle_sha256: sha,
      content_tree_sha256: sha,
      manifest_sha256: sha,
      sbom_sha256: sha,
      build_report_sha256: sha,
      detached_bundle_signature: detachedSignature,
      publisher_signature_signed_at: '2026-08-14T09:59:00.000Z',
      verification: {
        outcome: 'verified',
        verified_at: '2026-08-14T10:00:00.000Z',
        bundle_integrity_verified: true,
        signature_verified: true,
        sbom_verified: true,
        build_provenance_verified: true,
        trust_store: {
          store_id: 'publisher-trust',
          revision: '1',
          root_sha256: sha,
          key_record_sha256: sha,
        },
      },
      publication: {
        ui_content_root: `sha256/${sha}`,
        ui_content_sha256: sha,
        immutable: true,
        atomic: true,
        in_place_mutation: false,
        publication_id: '00000000-0000-4000-8000-000000000015',
        publisher_instance_id: '00000000-0000-4000-8000-000000000011',
        published_at: '2026-08-14T10:01:00.000Z',
        atomic_switch_sha256: sha,
      },
      produced_at: '2026-08-14T10:02:00.000Z',
    } as const
    const releaseEligibility = {
      release_id: releaseAttestation.release_id,
      plugin_id: releaseAttestation.plugin_id,
      plugin_version_id: releaseAttestation.plugin_version_id,
      plugin_slug: releaseAttestation.plugin_slug,
      plugin_version: releaseAttestation.plugin_version,
      manifest_sha256: releaseAttestation.manifest_sha256,
      content_tree_sha256: releaseAttestation.content_tree_sha256,
      bundle_sha256: releaseAttestation.bundle_sha256,
      state: 'released',
      revoked_at: null,
      verification_attestation: releaseAttestation,
    } as const
    const launchAuthorization = {
      schema_version: 1,
      authorization_id: '00000000-0000-4000-8000-000000000016',
      issuer: 'sara-core',
      issued_at: '2026-08-14T10:02:00.000Z',
      expires_at: '2026-08-14T10:05:00.000Z',
      tenant_id: '00000000-0000-4000-8000-000000000017',
      installation_id: '00000000-0000-4000-8000-000000000018',
      plugin_id: releaseAttestation.plugin_id,
      plugin_version_id: releaseAttestation.plugin_version_id,
      plugin_slug: releaseAttestation.plugin_slug,
      plugin_version: releaseAttestation.plugin_version,
      immutable_release_id: releaseAttestation.release_id,
      bundle_sha256: releaseAttestation.bundle_sha256,
      content_tree_sha256: releaseAttestation.content_tree_sha256,
      manifest_sha256: releaseAttestation.manifest_sha256,
      release_verification_attestation_id: releaseAttestation.attestation_id,
      release_verification_attestation_sha256:
        sha256CoreReleaseVerificationAttestationV1(releaseAttestation),
      backend_entrypoint: 'backend/index.mjs',
      backend_entrypoint_sha256: sha,
      permission_snapshot_sha256: sha,
    } as const
    const cases = [
      {
        filename: 'plugin-runtime-versions-v1.schema.json',
        zod: PluginRuntimeVersionSetV1Schema,
        valid: PLUGIN_RUNTIME_VERSION_SET_V1,
        invalid: { ...PLUGIN_RUNTIME_VERSION_SET_V1, runtime_api_version: 2 },
      },
      {
        filename: 'plugin-capability-rpc-request-v1.schema.json',
        zod: CapabilityRpcRequestV1Schema,
        valid: {
          v: 1,
          id: 'rpc_schema01',
          method: 'runtime.log.v1',
          params: { level: 'info', message: 'ready' },
        },
        invalid: {
          v: 1,
          id: 'rpc_schema01',
          method: 'runtime.log.v1',
          params: { level: 'info', message: 'ready', extra: true },
        },
      },
      {
        // The optional child-stable operation tag: bounded positive integer, additive only.
        filename: 'plugin-capability-rpc-request-v1.schema.json',
        zod: CapabilityRpcRequestV1Schema,
        valid: {
          v: 1,
          id: 'rpc_schema01',
          method: 'runtime.log.v1',
          operation_sequence: 2,
          params: { level: 'info', message: 'ready' },
        },
        invalid: {
          v: 1,
          id: 'rpc_schema01',
          method: 'runtime.log.v1',
          operation_sequence: 0,
          params: { level: 'info', message: 'ready' },
        },
      },
      {
        filename: 'plugin-capability-rpc-response-v1.schema.json',
        zod: CapabilityRpcResponseSchema,
        valid: { v: 1, id: 'rpc_schema01', ok: true, result: null },
        invalid: { v: 1, id: 'rpc_schema01', ok: true, result: null, extra: true },
      },
      {
        filename: 'plugin-secret-reference-v1.schema.json',
        zod: SecretReferenceV1Schema,
        valid: secretReference,
        invalid: { value: 'plaintext-secret' },
      },
      {
        filename: 'plugin-event-filter-v1.schema.json',
        zod: PluginEventFilterV1Schema,
        valid: {
          filter_version: 1,
          match: 'all',
          clauses: [{ op: 'eq', path: 'data.status', value: 'open' }],
        },
        invalid: {
          filter_version: 1,
          match: 'any',
          clauses: [{ op: 'eq', path: 'data.status', value: 'open' }],
        },
      },
      {
        filename: 'plugin-trigger-input-v1.schema.json',
        zod: PluginTriggerInputV1Schema,
        valid: {
          trigger_input_version: 1,
          invocation_type: 'core_event',
          subscription_id: '00000000-0000-4000-8000-000000000004',
          event_pattern: 'core.task.*',
          event_filter_sha256: null,
          replay: false,
          delivered_at: '2026-08-14T10:00:01.000Z',
          event,
        },
        invalid: {
          trigger_input_version: 1,
          invocation_type: 'core_event',
          subscription_id: '00000000-0000-4000-8000-000000000004',
          event_pattern: 'core.task.*',
          event_filter_sha256: null,
          replay: false,
          delivered_at: '2026-08-14T10:00:01.000Z',
          event,
          extra: true,
        },
      },
      {
        filename: 'plugin-content-tree-v1.schema.json',
        zod: BundleContentTreeV1Schema,
        valid: {
          content_tree_version: 1,
          hash_algorithm: 'sha256',
          entries: [
            { path: 'index.mjs', type: 'file', byte_length: 1, sha256: sha, executable: false },
          ],
        },
        invalid: {
          content_tree_version: 1,
          hash_algorithm: 'sha256',
          entries: [
            {
              path: 'index.mjs',
              type: 'symlink',
              byte_length: 1,
              sha256: sha,
              executable: false,
            },
          ],
        },
      },
      {
        filename: 'plugin-detached-bundle-signature-v1.schema.json',
        zod: DetachedBundleSignatureV1Schema,
        valid: {
          signature_format: 'sara.detached-ed25519.v1',
          payload: {
            signature_payload_version: 1,
            signature_context: 'sara.plugin-bundle.v1',
            signature_algorithm: 'ed25519',
            key_id: 'publisher-key',
            plugin_slug: 'hello-plugin',
            plugin_version: '1.0.0',
            manifest_sha256: sha,
            content_tree_sha256: sha,
            bundle_sha256: sha,
            runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
          },
          payload_sha256: sha,
          signature_base64: signature,
        },
        invalid: {
          signature_format: 'sara.detached-ed25519.v1',
          payload: { unsigned: true },
          payload_sha256: sha,
          signature_base64: signature,
        },
      },
      {
        filename: 'plugin-core-release-verification-attestation-v1.schema.json',
        zod: CoreReleaseVerificationAttestationSchema,
        valid: releaseAttestation,
        invalid: { ...releaseAttestation, plugin_slug: 'Core.Tasks' },
      },
      {
        filename: 'plugin-structural-release-eligibility-v1.schema.json',
        zod: StructurallyReleaseEligibleSchema,
        valid: releaseEligibility,
        invalid: { ...releaseEligibility, plugin_slug: 'Core.Tasks' },
      },
      {
        filename: 'plugin-runner-launch-authorization-v1.schema.json',
        zod: RunnerLaunchAuthorizationSchema,
        valid: launchAuthorization,
        invalid: { ...launchAuthorization, extra: true },
      },
    ] as const

    // One compiled validator per artifact: cases may exercise the same schema twice.
    const validators = new Map<string, ReturnType<typeof ajv.compile>>()
    for (const testCase of cases) {
      let validate = validators.get(testCase.filename)
      if (validate === undefined) {
        validate = ajv.compile(generateJsonSchemas()[testCase.filename] as object)
        validators.set(testCase.filename, validate)
      }
      expect(testCase.zod.safeParse(testCase.valid).success, testCase.filename).toBe(true)
      expect(
        validate(testCase.valid),
        `${testCase.filename}: ${JSON.stringify(validate.errors)}`
      ).toBe(true)
      expect(testCase.zod.safeParse(testCase.invalid).success, testCase.filename).toBe(false)
      expect(validate(testCase.invalid), testCase.filename).toBe(false)
    }

    const semanticOnlyCases = [
      {
        filename: 'plugin-core-release-verification-attestation-v1.schema.json',
        zod: CoreReleaseVerificationAttestationSchema,
        invalid: { ...releaseAttestation, plugin_slug: 'other-plugin' },
      },
      {
        filename: 'plugin-structural-release-eligibility-v1.schema.json',
        zod: StructurallyReleaseEligibleSchema,
        invalid: { ...releaseEligibility, bundle_sha256: 'b'.repeat(64) },
      },
      {
        filename: 'plugin-runner-launch-authorization-v1.schema.json',
        zod: RunnerLaunchAuthorizationSchema,
        invalid: { ...launchAuthorization, expires_at: '2026-08-14T10:01:59.999Z' },
      },
    ] as const

    const semanticAjv = createAjv()
    for (const testCase of semanticOnlyCases) {
      const generated = generateJsonSchemas()[testCase.filename]
      const validateShape = semanticAjv.compile(generated as object)
      expect(validateShape(testCase.invalid), testCase.filename).toBe(true)
      expect(testCase.zod.safeParse(testCase.invalid).success, testCase.filename).toBe(false)
      expect(generated).toMatchObject({
        'x-sara-semantic-validator': {
          json_schema_shape_only: true,
          required_for_structural_acceptance: true,
        },
      })
    }
  })

  it('declares semantic validators where JSON Schema cannot carry request context or trust checks', () => {
    const generated = generateJsonSchemas()
    expect(generated['plugin-capability-rpc-response-v1.schema.json']).toMatchObject({
      'x-sara-semantic-validator': {
        export: 'validateCapabilityRpcResponseV1',
        requires_request: true,
        secrets_get_result: 'opaque_secret_reference_v1',
      },
    })
    expect(generated['plugin-capability-rpc-request-v1.schema.json']).toMatchObject({
      'x-sara-semantic-validator': {
        allowed_secret_reference_positions: [
          'network.fetch.v1.params.authorization.secret_reference',
        ],
        canonical_handle_literals_forbidden_outside_allowed_positions: true,
        encoded_or_transformed_strings_are_ordinary_non_resolvable_data: true,
        plaintext_dlp_guarantee: false,
      },
    })
    expect(generated['plugin-secret-reference-v1.schema.json']).toMatchObject({
      $comment: expect.stringContaining(
        'Structural schema validation and context-shape matching do not establish issuance'
      ),
      'x-sara-semantic-validator': {
        schema_validation_does_not_prove_issuance: true,
        context_shape_matching_does_not_prove_issuance: true,
        non_authoritative_context_helper: 'secretReferenceV1MatchesContextShape',
        broker_private_nominal_issuance_registry_required: true,
        public_issuance_registry_or_mint_available: false,
      },
    })
    expect(generated['plugin-core-release-verification-attestation-v1.schema.json']).toMatchObject({
      $comment: expect.stringContaining('do not establish Core provenance'),
      'x-sara-semantic-validator': {
        non_authoritative_manifest_identity_helper:
          'coreReleaseAttestationV1MatchesManifestIdentityShape',
        strict_cross_field_schema_export: 'CoreReleaseVerificationAttestationSchema',
        json_schema_shape_only: true,
        required_for_structural_acceptance: true,
        schema_validation_does_not_prove_core_provenance: true,
        authenticated_core_transport_required: true,
        runtime_nominal_core_authority_required: true,
        publisher_key_trust_and_detached_signature_verification_required: true,
      },
    })
    expect(generated['plugin-structural-release-eligibility-v1.schema.json']).toMatchObject({
      $comment: expect.stringContaining('does not establish release eligibility'),
      'x-sara-semantic-validator': {
        export: 'hasStructurallyValidReleaseEligibility',
        json_schema_shape_only: true,
        required_for_structural_acceptance: true,
        structural_only: true,
        semantic_validation_does_not_prove_release_authority: true,
        authenticated_core_transport_required: true,
        runtime_nominal_core_authority_required: true,
      },
    })
    expect(generated['plugin-runner-launch-authorization-v1.schema.json']).toMatchObject({
      $comment: expect.stringContaining('do not establish launch authority'),
      'x-sara-semantic-validator': {
        non_authoritative_release_binding_helper:
          'runnerLaunchAuthorizationV1MatchesReleaseAttestationShape',
        strict_cross_field_schema_export: 'RunnerLaunchAuthorizationSchema',
        json_schema_shape_only: true,
        required_for_structural_acceptance: true,
        schema_validation_does_not_prove_launch_authority: true,
        authenticated_core_transport_required: true,
        runtime_nominal_core_authority_required: true,
        exact_release_attestation_digest_required: true,
      },
    })
    expect(
      validateCapabilityRpcResponseV1(
        {
          v: 1,
          id: 'rpc_schema01',
          method: 'storage.query.v1',
          params: { sql: 'select 1' },
        },
        {
          v: 1,
          id: 'rpc_schema01',
          ok: true,
          result: null,
        }
      ).success
    ).toBe(false)
    expect(generated['plugin-content-tree-v1.schema.json']).toMatchObject({
      'x-sara-semantic-validator': { export: 'sha256BundleContentTreeV1' },
    })
    expect(generated['plugin-detached-bundle-signature-v1.schema.json']).toMatchObject({
      'x-sara-semantic-validator': {
        export: 'verifyDetachedBundleSignatureV1',
        required_trusted_inputs: ['public_key_base64', 'expected_verification_context'],
        public_key_must_be_trusted: true,
      },
    })
  })

  it('keeps malformed network URL rejection in Zod and generated-schema parity', () => {
    const schema = generateJsonSchemas()['plugin-capability-rpc-request-v1.schema.json'] as object
    const validate = createAjv().compile(schema)
    const invalidUrlRequest = {
      v: 1,
      id: 'rpc_schema01',
      method: 'network.fetch.v1',
      params: { url: 'not a valid URI' },
    }

    expect(CapabilityRpcRequestV1Schema.safeParse(invalidUrlRequest).success).toBe(false)
    expect(validate(invalidUrlRequest), JSON.stringify(validate.errors)).toBe(false)
    expect(JSON.stringify(schema)).toContain('"format":"uri"')
  })

  it('keeps opaque secret references structural at only the reviewed network position', () => {
    const schema = generateJsonSchemas()['plugin-capability-rpc-request-v1.schema.json'] as object
    const validate = createAjv().compile(schema)
    const reference = {
      reference_version: 1,
      kind: 'secret_handle',
      handle_id: 'sr1_AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE',
      issued_for_rpc_id: 'rpc_schema01',
      tenant_id: '00000000-0000-4000-8000-000000000002',
      installation_id: '00000000-0000-4000-8000-000000000008',
      attempt_id: '00000000-0000-4000-8000-000000000009',
      permission_epoch: 3,
    }
    const rpc = (method: string, params: unknown) => ({
      v: 1,
      id: 'rpc_schema01',
      method,
      params,
    })
    const allowed = rpc('network.fetch.v1', {
      url: 'https://api.example.test/items',
      authorization: { scheme: 'bearer', secret_reference: reference },
    })
    expect(CapabilityRpcRequestV1Schema.safeParse(allowed).success).toBe(true)
    expect(validate(allowed), JSON.stringify(validate.errors)).toBe(true)

    const forbidden = [
      rpc('runtime.log.v1', {
        level: 'info',
        message: 'reference',
        metadata: { reference },
      }),
      rpc('storage.query.v1', { sql: 'select $1', parameters: [reference.handle_id] }),
      rpc('events.emit.v1', {
        type: 'plugin.hello-plugin.changed.v1',
        data: { reference },
      }),
      rpc('core.tasks.read.v1', { input: { reference } }),
      rpc('network.fetch.v1', {
        url: 'https://api.example.test/items',
        headers: { authorization: `Bearer ${reference.handle_id}` },
      }),
    ]
    for (const candidate of forbidden) {
      expect(CapabilityRpcRequestV1Schema.safeParse(candidate).success).toBe(false)
      expect(validate(candidate), JSON.stringify(candidate)).toBe(false)
    }
  })
})
