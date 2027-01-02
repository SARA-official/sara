import { describe, expect, expectTypeOf, it } from 'vitest'
import { sha256BundleSignaturePayloadV1 } from './bundle-integrity'
import {
  CapabilityMethodSchema,
  CapabilityRpcRequestSchema,
  CapabilityRpcRequestV1Schema,
  CapabilityRpcResponseSchema,
  MAX_CAPABILITY_OPERATION_SEQUENCE_V1,
} from './capability-rpc'
import { PLUGIN_RUNTIME_VERSION_SET_V1 } from './compatibility'
import {
  AttemptTransitionSchema,
  DispatchEnvelopeSchema,
  DispatchRecordSchema,
  DispatchResultSchema,
  DispatchTransitionSchema,
  AttemptRecordSchema,
  isAllowedAttemptTransition,
  isAllowedDispatchTransition,
  validateDispatchRequestForHandler,
} from './dispatch'
import { PluginEventEnvelopeSchema } from './events'
import {
  HostBatchAckSchema,
  HostCommandEnvelopeSchema,
  HostCommandResultSchema,
  HostEnrollmentRequestSchema,
  HostEnrollmentResponseSchema,
  HostEventBatchSchema,
  HostEventSchema,
  HostHeartbeatSchema,
  HostReconciliationRequestSchema,
  HostReconciliationResponseSchema,
  getHostCommandSignedBody,
  getHostServerResponseSignedBody,
  validateHostAuthenticatedMessageIntegrity,
  validateHostCommandForExecution,
  validateHostCommandHashes,
  validateHostServerResponseHash,
} from './host-protocol'
import {
  CoreReleaseVerificationAttestationSchema,
  PLUGIN_MANIFEST_SEMANTIC_RULES,
  PluginManifestStructuralSchema,
  PluginManifestSchema,
  coreReleaseAttestationV1MatchesManifestIdentityShape,
  hasStructurallyValidReleaseEligibility,
  sha256CoreReleaseVerificationAttestationV1,
  type CoreReleaseVerificationAttestation,
  validatePluginManifestForActivation,
} from './manifest'
import { PluginErrorCodeSchema, sha256CanonicalJson, sha256HostEventV1 } from './index'
import {
  MAX_CAPABILITY_FRAME_BYTES,
  MAX_INVOCATION_FRAME_BYTES,
  MAX_RESULT_FRAME_BYTES,
  PLUGIN_CAPABILITY_REQUEST_FD,
  PLUGIN_CAPABILITY_RESPONSE_FD,
  PluginInvocationEnvelopeSchema,
  PluginResultEnvelopeSchema,
  RunnerLaunchAuthorizationSchema,
  runnerLaunchAuthorizationV1MatchesReleaseAttestationShape,
  type RunnerLaunchAuthorization,
  validatePluginRuntimeRegistry,
} from './runtime'
import {
  MemoryUiNonceConsumer,
  UiIframePolicySchema,
  UiSessionSchema,
  sha256UiBootstrapNonce,
  validateUiHandshake,
} from './ui-session'

const UUIDS = {
  session: '00000000-0000-4000-8000-000000000001',
  installation: '00000000-0000-4000-8000-000000000002',
  actor: '00000000-0000-4000-8000-000000000003',
  tenant: '00000000-0000-4000-8000-000000000004',
  issuer: '00000000-0000-4000-8000-000000000005',
  release: '00000000-0000-4000-8000-000000000006',
  version: '00000000-0000-4000-8000-000000000007',
  attestation: '00000000-0000-4000-8000-000000000008',
  publication: '00000000-0000-4000-8000-000000000009',
  command: '00000000-0000-4000-8000-000000000010',
  dispatch: '00000000-0000-4000-8000-000000000011',
  host: '00000000-0000-4000-8000-000000000012',
} as const

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SIGNATURE = `${'A'.repeat(86)}==`
const ED25519_PUBLIC_KEY = `${'A'.repeat(43)}=`
const ISSUED_AT = '2026-08-14T10:00:00.000Z'

const validManifest = {
  schema_version: '1',
  plugin: {
    slug: 'hello-plugin',
    name: 'Hello Plugin',
    version: '0.1.0',
    api_version: '1',
    publisher: 'sara-test',
  },
  backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
  runtime: { timeout_ms: 1000, max_concurrency: 1, max_attempts: 1, result_limit_bytes: 262_144 },
  handlers: [
    {
      key: 'test.health',
      export: 'testHealth',
      invocation_types: ['test'],
      idempotency: 'required',
    },
    {
      key: 'api.ui',
      export: 'ui',
      invocation_types: ['ui_request'],
      idempotency: 'not_applicable',
    },
  ],
  permissions: [{ key: 'plugin.view', required: true, reason_i18n_key: 'permission.plugin.view' }],
  hooks: [{ hook_type: 'ON_TEST', handler: 'test.health' }],
  gateway_routes: [
    {
      method: 'POST',
      path: '/ui',
      handler: 'api.ui',
      exposure: 'ui_session',
      auth_profile: 'ui_session',
      body_limit_bytes: 65_536,
    },
  ],
  ui: {
    surfaces: [
      {
        key: 'main',
        kind: 'page',
        route: '/main/:itemId',
        entrypoint: 'ui/index.html',
        label_i18n_key: 'ui.main',
        required_scope: 'plugin.view',
      },
    ],
    translations: { en: 'ui/locales/en.json' },
  },
  settings: {
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: { enabled: { type: 'boolean' } },
    },
    defaults: { enabled: true },
  },
  secrets: [
    { key: 'API_KEY', required: true, label_i18n_key: 'secret.api', usage: ['test.health'] },
  ],
  storage: {
    migrations: [{ key: '0001', path: 'migrations/0001.sql', sha256: SHA_A, destructive: false }],
  },
} as const

const validDetachedBundleSignaturePayload = {
  signature_payload_version: 1,
  signature_context: 'sara.plugin-bundle.v1',
  signature_algorithm: 'ed25519',
  key_id: 'publisher-key-1',
  plugin_slug: validManifest.plugin.slug,
  plugin_version: validManifest.plugin.version,
  manifest_sha256: SHA_A,
  content_tree_sha256: SHA_B,
  bundle_sha256: SHA_A,
  runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
} as const

const validDetachedBundleSignature = {
  signature_format: 'sara.detached-ed25519.v1',
  payload: validDetachedBundleSignaturePayload,
  payload_sha256: sha256BundleSignaturePayloadV1(validDetachedBundleSignaturePayload),
  signature_base64: SIGNATURE,
} as const

const validAttestation = {
  attestation_version: 1,
  attestation_type: 'sara.core.release-verification',
  attestation_id: UUIDS.attestation,
  issuer: 'sara-core',
  issuer_instance_id: UUIDS.issuer,
  release_id: UUIDS.release,
  plugin_id: UUIDS.session,
  plugin_version_id: UUIDS.version,
  plugin_slug: validManifest.plugin.slug,
  plugin_version: validManifest.plugin.version,
  bundle_sha256: SHA_A,
  content_tree_sha256: SHA_B,
  manifest_sha256: SHA_A,
  sbom_sha256: SHA_B,
  build_report_sha256: SHA_A,
  detached_bundle_signature: validDetachedBundleSignature,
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
      revision: '42',
      root_sha256: SHA_A,
      key_record_sha256: SHA_B,
    },
  },
  publication: {
    ui_content_root: `sha256/${SHA_B}`,
    ui_content_sha256: SHA_B,
    immutable: true,
    atomic: true,
    in_place_mutation: false,
    publication_id: UUIDS.publication,
    publisher_instance_id: UUIDS.issuer,
    published_at: '2026-08-14T10:01:00.000Z',
    atomic_switch_sha256: SHA_A,
  },
  produced_at: '2026-08-14T10:02:00.000Z',
} as const

describe('manifest and release contracts', () => {
  it('accepts a cross-referenced Node 22 manifest with valid JSON Schema defaults', () => {
    expect(PluginManifestSchema.safeParse(validManifest).success).toBe(true)
    expect(validatePluginManifestForActivation(validManifest)).toMatchObject({
      success: true,
      phase: 'complete',
      activation_eligible: true,
    })
  })

  it('rejects unknown, empty, and type-coerced manifest contract versions', () => {
    for (const [path, candidates] of [
      ['schema_version', ['2', '0', '', 1, '1.0', undefined]],
      ['plugin.api_version', ['2', '0', '', 1, '1.0', undefined]],
    ] as const) {
      for (const offered of candidates) {
        const candidate = structuredClone(validManifest) as any
        if (path === 'schema_version') candidate.schema_version = offered
        else candidate.plugin.api_version = offered
        expect(
          PluginManifestSchema.safeParse(candidate).success,
          `${path}=${String(offered)}`
        ).toBe(false)
        expect(validatePluginManifestForActivation(candidate).success).toBe(false)
      }
    }
  })

  it('keeps structural acceptance distinct from semantic activation eligibility', () => {
    const invalidDefaults = structuredClone(validManifest) as any
    invalidDefaults.settings.defaults.enabled = 'yes'
    const danglingHook = structuredClone(validManifest) as any
    danglingHook.hooks[0].handler = 'missing.handler'
    const wrongHookType = structuredClone(validManifest) as any
    wrongHookType.hooks[0].handler = 'api.ui'

    for (const [candidate, ruleId] of [
      [invalidDefaults, PLUGIN_MANIFEST_SEMANTIC_RULES.settingsDefaults],
      [danglingHook, PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences],
      [wrongHookType, PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences],
    ] as const) {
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

  it.each([
    '/etc/passwd',
    '../outside.sql',
    'ui\\index.html',
    'https://evil.invalid/a',
    'ui/a?token=x',
  ])('rejects unsafe bundle path %s', (entrypoint) => {
    expect(
      PluginManifestSchema.safeParse({
        ...validManifest,
        backend: { ...validManifest.backend, entrypoint },
      }).success
    ).toBe(false)
  })

  it.each(['//evil.invalid', '/../admin', '/a//b', '/a?token=x', '/a#fragment'])(
    'rejects unsafe or non-normalized UI route %s',
    (route) => {
      const manifest = structuredClone(validManifest) as any
      manifest.ui.surfaces[0].route = route
      expect(PluginManifestSchema.safeParse(manifest).success).toBe(false)
    }
  )

  it('lets a surface name only ui_request handlers it may invoke', () => {
    const allowed = structuredClone(validManifest) as any
    allowed.ui.surfaces[0].handlers = ['api.ui']
    expect(PluginManifestSchema.safeParse(allowed).success).toBe(true)

    // Declared, but not callable from a UI: `test.health` has no `ui_request` invocation type.
    const notUi = structuredClone(validManifest) as any
    notUi.ui.surfaces[0].handlers = ['test.health']
    expect(PluginManifestSchema.safeParse(notUi).success).toBe(false)

    const dangling = structuredClone(validManifest) as any
    dangling.ui.surfaces[0].handlers = ['missing.handler']
    expect(PluginManifestSchema.safeParse(dangling).success).toBe(false)

    const duplicate = structuredClone(validManifest) as any
    duplicate.ui.surfaces[0].handlers = ['api.ui', 'api.ui']
    expect(PluginManifestSchema.safeParse(duplicate).success).toBe(false)
  })

  it('rejects duplicate keys, dangling references, schedule mismatches, unsupported Node ranges, and invalid defaults', () => {
    const duplicate = structuredClone(validManifest) as any
    duplicate.handlers.push(duplicate.handlers[0])
    expect(PluginManifestSchema.safeParse(duplicate).success).toBe(false)

    const dangling = structuredClone(validManifest) as any
    dangling.hooks[0].handler = 'missing.handler'
    expect(PluginManifestSchema.safeParse(dangling).success).toBe(false)

    const schedule = structuredClone(validManifest) as any
    schedule.hooks[0].schedule = {
      key: 'hourly',
      cron: '0 * * * *',
      timezone: 'UTC',
      misfire_policy: 'skip',
      concurrency_policy: 'forbid',
    }
    expect(PluginManifestSchema.safeParse(schedule).success).toBe(false)

    expect(
      PluginManifestSchema.safeParse({
        ...validManifest,
        backend: { ...validManifest.backend, node_range: '>=20' },
      }).success
    ).toBe(false)

    const invalidDefaults = structuredClone(validManifest) as any
    invalidDefaults.settings.defaults.enabled = 'yes'
    expect(PluginManifestSchema.safeParse(invalidDefaults).success).toBe(false)

    const missingSurfacePermission = structuredClone(validManifest) as any
    missingSurfacePermission.permissions = []
    expect(PluginManifestSchema.safeParse(missingSurfacePermission).success).toBe(false)

    const wrongHookInvocation = structuredClone(validManifest) as any
    wrongHookInvocation.hooks[0].handler = 'api.ui'
    expect(PluginManifestSchema.safeParse(wrongHookInvocation).success).toBe(false)
  })

  it('requires a complete Core-produced verification attestation and accurately names structural eligibility', () => {
    const parsedAttestation = CoreReleaseVerificationAttestationSchema.parse(validAttestation)
    expectTypeOf(parsedAttestation).toEqualTypeOf<CoreReleaseVerificationAttestation>()
    expect(validDetachedBundleSignature.payload_sha256).toBe(
      'd664cb82e5392c8ada1f865de51ac96d627cf79a3e9f36c1a01ce2771f6d76ca'
    )
    expect(sha256CoreReleaseVerificationAttestationV1(validAttestation)).toBe(
      '91b3c25198bb0410164467b22b13bbefeb63dda21674c7ae4260e5a877538466'
    )
    expect(
      coreReleaseAttestationV1MatchesManifestIdentityShape(validAttestation, validManifest, SHA_A)
    ).toBe(true)

    const eligibility = {
      release_id: UUIDS.release,
      plugin_id: UUIDS.session,
      plugin_version_id: UUIDS.version,
      plugin_slug: validManifest.plugin.slug,
      plugin_version: validManifest.plugin.version,
      manifest_sha256: SHA_A,
      content_tree_sha256: SHA_B,
      bundle_sha256: SHA_A,
      state: 'released',
      revoked_at: null,
      verification_attestation: validAttestation,
    } as const
    expect(hasStructurallyValidReleaseEligibility(eligibility)).toBe(true)
    for (const candidate of [
      { ...eligibility, release_id: UUIDS.actor },
      { ...eligibility, plugin_id: UUIDS.actor },
      { ...eligibility, plugin_version_id: UUIDS.actor },
      { ...eligibility, plugin_slug: 'other-plugin' },
      { ...eligibility, plugin_version: '0.2.0' },
      { ...eligibility, manifest_sha256: SHA_B },
      { ...eligibility, content_tree_sha256: SHA_A },
      { ...eligibility, bundle_sha256: SHA_B },
    ]) {
      expect(hasStructurallyValidReleaseEligibility(candidate)).toBe(false)
    }
    expect(
      hasStructurallyValidReleaseEligibility({
        signature: 'x'.repeat(40),
        signed_by: 'ci',
        verified: true,
        state: 'released',
      })
    ).toBe(false)
    expect(
      hasStructurallyValidReleaseEligibility({
        ...eligibility,
        release_id: UUIDS.version,
      })
    ).toBe(false)
  })

  it('cross-binds Core identity to the signed bundle payload and canonical manifest identity', () => {
    const resignedPayload = {
      ...validDetachedBundleSignaturePayload,
      plugin_slug: 'other-plugin',
    }
    const resignedOtherPlugin = {
      ...validAttestation,
      detached_bundle_signature: {
        ...validDetachedBundleSignature,
        payload: resignedPayload,
        payload_sha256: sha256BundleSignaturePayloadV1(resignedPayload),
      },
    }

    for (const candidate of [
      { ...validAttestation, plugin_slug: 'other-plugin' },
      { ...validAttestation, plugin_version: '9.9.9' },
      { ...validAttestation, manifest_sha256: SHA_B },
      { ...validAttestation, content_tree_sha256: SHA_A },
      { ...validAttestation, bundle_sha256: SHA_B },
      { ...validAttestation, publisher_signature_signed_at: '2026-08-14T10:00:01.000Z' },
      resignedOtherPlugin,
      {
        ...validAttestation,
        detached_bundle_signature: {
          ...validDetachedBundleSignature,
          payload_sha256: SHA_A,
        },
      },
      { ...validAttestation, extra: true },
      { ...validAttestation, plugin_slug: 'Core.Tasks' },
    ]) {
      expect(CoreReleaseVerificationAttestationSchema.safeParse(candidate).success).toBe(false)
    }
    const attestationWithoutSlug = Object.fromEntries(
      Object.entries(validAttestation).filter(([key]) => key !== 'plugin_slug')
    )
    expect(CoreReleaseVerificationAttestationSchema.safeParse(attestationWithoutSlug).success).toBe(
      false
    )

    const coherentlyResignedOtherPlugin = {
      ...resignedOtherPlugin,
      plugin_slug: resignedPayload.plugin_slug,
    }
    expect(
      CoreReleaseVerificationAttestationSchema.safeParse(coherentlyResignedOtherPlugin).success
    ).toBe(true)
    expect(
      coreReleaseAttestationV1MatchesManifestIdentityShape(
        coherentlyResignedOtherPlugin,
        validManifest,
        SHA_A
      )
    ).toBe(false)
    expect(
      coreReleaseAttestationV1MatchesManifestIdentityShape(
        validAttestation,
        { ...validManifest, plugin: { ...validManifest.plugin, version: '0.2.0' } },
        SHA_A
      )
    ).toBe(false)
    expect(
      coreReleaseAttestationV1MatchesManifestIdentityShape(validAttestation, validManifest, SHA_B)
    ).toBe(false)
  })
})

describe('UI session boundary', () => {
  const nonce = 'n'.repeat(32)
  const nonceSha256 = sha256UiBootstrapNonce(nonce)
  const source = {}
  const now = Date.parse(ISSUED_AT) + 1000
  const session = {
    session_id: UUIDS.session,
    issuer: 'sara-core',
    issuer_instance_id: UUIDS.issuer,
    actor_id: UUIDS.actor,
    tenant_id: UUIDS.tenant,
    installation_id: UUIDS.installation,
    surface_key: 'main',
    surface_route: '/main',
    gateway_origin: 'https://plugins.hosted-sara.example',
    product_origin: 'https://app.hosted-sara.example',
    asset_url: `https://plugins.hosted-sara.example/sha256/${SHA_A}/ui/index.html`,
    bootstrap_nonce_sha256: nonceSha256,
    browser_session_id: UUIDS.publication,
    immutable_release_id: UUIDS.release,
    release_epoch: 2,
    permission_epoch: 3,
    granted_scopes: ['plugin.view'],
    issued_at: ISSUED_AT,
    expires_at: '2026-08-14T10:05:00.000Z',
    max_expires_at: '2026-08-14T10:30:00.000Z',
    ttl_seconds: 300,
    revoked_at: null,
    revocation_reason: null,
  } as const
  const message = {
    message_type: 'SARA_PLUGIN_UI_READY',
    session_id: UUIDS.session,
    nonce,
  } as const
  const binding = {
    actorId: UUIDS.actor,
    tenantId: UUIDS.tenant,
    installationId: UUIDS.installation,
    surfaceKey: 'main',
    browserSessionId: UUIDS.publication,
    immutableReleaseId: UUIDS.release,
    releaseEpoch: 2,
    permissionEpoch: 3,
  } as const

  it('checks actual trusted origin/source and consumes a nonce exactly once', () => {
    expect(UiSessionSchema.safeParse(session).success).toBe(true)
    const nonces = new MemoryUiNonceConsumer(new Map([[UUIDS.session, nonceSha256]]))
    expect(
      validateUiHandshake(
        { ...message, nonce: 'x'.repeat(32) },
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        nonces,
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_NONCE_INVALID' })
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        nonces,
        now
      ).ok
    ).toBe(true)
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        nonces,
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_NONCE_REPLAY' })
  })

  it('rejects serialized-origin tricks, wrong source, session/binding mismatch, expiry, and revocation', () => {
    const newNonces = () => new MemoryUiNonceConsumer(new Map([[UUIDS.session, nonceSha256]]))
    expect(
      validateUiHandshake(
        { ...message, origin: session.gateway_origin },
        session,
        { origin: 'https://evil.invalid', source, expectedSource: source },
        binding,
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SESSION_INVALID' })
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: 'https://evil.invalid', source, expectedSource: source },
        binding,
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_ORIGIN_MISMATCH' })
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: session.gateway_origin, source: {}, expectedSource: source },
        binding,
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SOURCE_MISMATCH' })
    expect(
      validateUiHandshake(
        { ...message, session_id: UUIDS.installation },
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SESSION_INVALID' })
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        { ...binding, permissionEpoch: 4 },
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SESSION_BINDING_MISMATCH' })
    expect(
      validateUiHandshake(
        message,
        session,
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        newNonces(),
        Date.parse(session.expires_at)
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SESSION_EXPIRED' })
    expect(
      validateUiHandshake(
        message,
        { ...session, revoked_at: ISSUED_AT, revocation_reason: 'logout' },
        { origin: session.gateway_origin, source, expectedSource: source },
        binding,
        newNonces(),
        now
      )
    ).toEqual({ ok: false, code: 'PLUGIN_UI_SESSION_REVOKED' })
  })

  it('prohibits URL tokens and allow-same-origin', () => {
    expect(
      UiSessionSchema.safeParse({ ...session, asset_url: `${session.asset_url}?token=secret` })
        .success
    ).toBe(false)
    for (const smuggled of ['token=secret/ui/a.mjs', 'session/ui/a.mjs', 'ui/a.mjs;jwt']) {
      expect(
        UiSessionSchema.safeParse({
          ...session,
          asset_url: `https://plugins.hosted-sara.example/sha256/${SHA_A}/${smuggled}`,
        }).success
      ).toBe(false)
    }
    expect(
      UiSessionSchema.safeParse({
        ...session,
        asset_url: `https://plugins.hosted-sara.example/sha256/${SHA_A}/ui/sessions.mjs`,
      }).success
    ).toBe(true)
    expect(
      UiSessionSchema.safeParse({
        ...session,
        gateway_origin: 'http://plugins.hosted-sara.example',
        asset_url: `http://plugins.hosted-sara.example/sha256/${SHA_A}/ui/index.html`,
      }).success
    ).toBe(false)
    expect(
      UiSessionSchema.safeParse({ ...session, product_origin: 'http://app.hosted-sara.example' }).success
    ).toBe(false)
    expect(
      UiSessionSchema.safeParse({
        ...session,
        asset_url: `http://plugins.hosted-sara.example/sha256/${SHA_A}/ui/index.html`,
      }).success
    ).toBe(false)
    expect(
      UiIframePolicySchema.safeParse({
        sandbox_tokens: ['allow-scripts', 'allow-forms'],
        referrer_policy: 'no-referrer',
      }).success
    ).toBe(true)
    expect(
      UiIframePolicySchema.safeParse({
        sandbox_tokens: ['allow-scripts', 'allow-same-origin'],
        referrer_policy: 'no-referrer',
      }).success
    ).toBe(false)
  })
})

describe('dispatch, event, RPC, and host protocol contracts', () => {
  it('enforces handler-declared idempotency and separates dispatch/attempt state machines', () => {
    const handler = validManifest.handlers[0]
    expect(
      validateDispatchRequestForHandler(
        { handler: 'test.health', invocation_type: 'test', mode: 'sync', input: {} },
        handler
      )
    ).toEqual({ success: false, code: 'PLUGIN_IDEMPOTENCY_CONFLICT' })
    expect(
      validateDispatchRequestForHandler(
        {
          handler: 'test.health',
          invocation_type: 'test',
          mode: 'sync',
          input: {},
          idempotency_key: 'once',
        },
        handler
      ).success
    ).toBe(true)
    expect(DispatchTransitionSchema.safeParse({ from: 'queued', to: 'crashed' }).success).toBe(
      false
    )
    expect(AttemptTransitionSchema.safeParse({ from: 'queued', to: 'running' }).success).toBe(false)
    expect(isAllowedDispatchTransition('queued', 'claimed')).toBe(true)
    expect(isAllowedAttemptTransition('running', 'crashed')).toBe(true)
    expect(isAllowedAttemptTransition('claimed', 'cancelled')).toBe(true)
    expect(isAllowedDispatchTransition('succeeded', 'running')).toBe(false)
  })

  it('requires lease/retry/reconciliation/dead-letter provenance on durable records', () => {
    const dispatchRecord = {
      id: UUIDS.dispatch,
      tenant_id: UUIDS.tenant,
      actor_id: UUIDS.actor,
      installation_id: UUIDS.installation,
      immutable_release_id: UUIDS.release,
      plugin_version_id: UUIDS.version,
      handler: 'test.health',
      invocation_type: 'test',
      state: 'queued',
      idempotency_requirement: 'required',
      idempotency_key: 'once',
      request_hash: SHA_A,
      payload_sha256: SHA_A,
      payload_bytes: 2,
      capability_snapshot_sha256: SHA_B,
      permission_epoch: 3,
      retry_policy: {
        max_attempts: 3,
        backoff: 'exponential',
        base_delay_ms: 100,
        max_delay_ms: 1000,
      },
      attempts_started: 0,
      next_attempt_at: ISSUED_AT,
      created_at: ISSUED_AT,
      available_at: ISSUED_AT,
      updated_at: ISSUED_AT,
      terminal_at: null,
      reconciliation: null,
      dead_letter: null,
    }
    expect(DispatchRecordSchema.safeParse(dispatchRecord).success).toBe(true)
    expect(
      DispatchRecordSchema.safeParse({
        ...dispatchRecord,
        state: 'dead_letter',
        terminal_at: ISSUED_AT,
      }).success
    ).toBe(false)

    const attemptRecord = {
      id: UUIDS.command,
      dispatch_id: UUIDS.dispatch,
      attempt: 1,
      state: 'running',
      claim_owner_id: UUIDS.issuer,
      claim_token_sha256: SHA_A,
      claimed_at: ISSUED_AT,
      lease_expires_at: '2026-08-14T10:01:00.000Z',
      lease_renewed_at: null,
      lease_renewal_count: 0,
      started_at: ISSUED_AT,
      finished_at: null,
      duration_ms: null,
      exit_code: null,
      termination_signal: null,
      result: null,
      result_sha256: null,
      result_bytes: null,
      error: null,
      cancellation_reason: null,
      retry_scheduled_at: null,
      reconciliation: null,
    }
    expect(AttemptRecordSchema.safeParse(attemptRecord).success).toBe(true)
    const missingClaimToken = { ...attemptRecord } as any
    delete missingClaimToken.claim_token_sha256
    expect(AttemptRecordSchema.safeParse(missingClaimToken).success).toBe(false)

    const succeededAttempt = {
      ...attemptRecord,
      state: 'succeeded',
      finished_at: '2026-08-14T10:00:01.000Z',
      duration_ms: 1000,
      exit_code: 0,
      result: {},
      result_sha256: sha256CanonicalJson({}),
      result_bytes: 2,
    }
    expect(AttemptRecordSchema.safeParse(succeededAttempt).success).toBe(true)
    expect(
      AttemptRecordSchema.safeParse({
        ...succeededAttempt,
        exit_code: 23,
        termination_signal: 'SIGSEGV',
        error: { code: 'PLUGIN_RUNNER_CRASH', message: 'crash', retryable: true },
      }).success
    ).toBe(false)
    expect(
      AttemptRecordSchema.safeParse({
        ...attemptRecord,
        state: 'failed',
        exit_code: 1,
        error: { code: 'PLUGIN_VALIDATION_FAILED', message: 'failed', retryable: false },
      }).success
    ).toBe(false)

    const cancelledBeforeStart = {
      ...attemptRecord,
      state: 'cancelled',
      started_at: null,
      finished_at: '2026-08-14T10:00:01.000Z',
      duration_ms: 0,
      error: {
        code: 'PLUGIN_DISPATCH_CANCELLED',
        message: 'Cancelled before the runner started.',
        retryable: false,
      },
      cancellation_reason: 'requested_before_start',
    }
    expect(AttemptRecordSchema.safeParse(cancelledBeforeStart).success).toBe(true)
    expect(AttemptRecordSchema.safeParse({ ...cancelledBeforeStart, exit_code: 0 }).success).toBe(
      false
    )
    expect(
      AttemptRecordSchema.safeParse({
        ...cancelledBeforeStart,
        result: {},
        result_sha256: sha256CanonicalJson({}),
      }).success
    ).toBe(false)
    expect(
      AttemptRecordSchema.safeParse({
        ...cancelledBeforeStart,
        cancellation_reason: 'user_requested',
      }).success
    ).toBe(false)

    const cooperativeCancellation = {
      ...cancelledBeforeStart,
      started_at: ISSUED_AT,
      duration_ms: 1000,
      exit_code: 0,
      cancellation_reason: 'user_requested',
    }
    expect(AttemptRecordSchema.safeParse(cooperativeCancellation).success).toBe(true)
    expect(
      AttemptRecordSchema.safeParse({
        ...cooperativeCancellation,
        exit_code: null,
        termination_signal: 'SIGTERM',
      }).success
    ).toBe(true)
    expect(
      AttemptRecordSchema.safeParse({
        ...cooperativeCancellation,
        exit_code: null,
      }).success
    ).toBe(false)
    expect(
      AttemptRecordSchema.safeParse({
        ...cooperativeCancellation,
        termination_signal: 'SIGTERM',
      }).success
    ).toBe(false)
    expect(
      AttemptRecordSchema.safeParse({
        ...cooperativeCancellation,
        error: { ...cooperativeCancellation.error, retryable: true },
      }).success
    ).toBe(false)
  })

  it('permits only state-specific dispatch results and bounded serialized payloads', () => {
    expect(
      DispatchResultSchema.safeParse({
        dispatch_id: UUIDS.dispatch,
        status: 'succeeded',
        retryable: false,
        attempts: 1,
        result: {},
        result_sha256: sha256CanonicalJson({}),
      }).success
    ).toBe(true)
    expect(
      DispatchResultSchema.safeParse({
        dispatch_id: UUIDS.dispatch,
        status: 'succeeded',
        retryable: false,
        attempts: 1,
        result: {},
        result_sha256: sha256CanonicalJson({}),
        error: { code: 'PLUGIN_RUNNER_CRASH', message: 'crash', retryable: true },
      }).success
    ).toBe(false)
    expect(
      DispatchResultSchema.safeParse({
        dispatch_id: UUIDS.dispatch,
        status: 'succeeded',
        retryable: false,
        attempts: 1,
        result: {},
        result_sha256: SHA_A,
      }).success
    ).toBe(false)
    expect(
      DispatchResultSchema.safeParse({
        dispatch_id: UUIDS.dispatch,
        status: 'failed',
        retryable: false,
        attempts: 1,
      }).success
    ).toBe(false)

    const envelope = {
      schema_version: 1,
      dispatch_id: UUIDS.dispatch,
      tenant_id: UUIDS.tenant,
      actor: { actor_id: UUIDS.actor, actor_type: 'user', scopes: ['plugin.view'] },
      installation_id: UUIDS.installation,
      immutable_release_id: UUIDS.release,
      plugin_version_id: UUIDS.version,
      permission_epoch: 3,
      capability_scope: {
        snapshot_id: UUIDS.attestation,
        permission_epoch: 3,
        declared: [],
        installation_grants_sha256: SHA_A,
        actor_scopes: [],
        platform_limits_sha256: SHA_A,
        effective_capabilities: [],
        snapshot_sha256: SHA_A,
        created_at: ISSUED_AT,
      },
      handler: 'test.health',
      invocation_type: 'test',
      idempotency_requirement: 'required',
      idempotency_key: 'once',
      request_hash: SHA_A,
      input: {},
      input_sha256: SHA_A,
      enqueued_at: ISSUED_AT,
      deadline_at: '2026-08-14T10:00:01.000Z',
    }
    expect(DispatchEnvelopeSchema.safeParse(envelope).success).toBe(true)
    for (const schema_version of [2, 0, '1', undefined]) {
      expect(DispatchEnvelopeSchema.safeParse({ ...envelope, schema_version }).success).toBe(false)
    }
    expect(
      DispatchEnvelopeSchema.safeParse({ ...envelope, input: 'x'.repeat(128 * 1024) }).success
    ).toBe(false)
  })

  it('freezes the runner/SDK boundary without exposing host paths or export-name runtime keys', () => {
    const launch = {
      schema_version: 1,
      authorization_id: UUIDS.publication,
      issuer: 'sara-core',
      issued_at: ISSUED_AT,
      expires_at: '2026-08-14T10:05:00.000Z',
      tenant_id: UUIDS.tenant,
      installation_id: UUIDS.installation,
      plugin_id: UUIDS.session,
      plugin_version_id: UUIDS.version,
      plugin_slug: validManifest.plugin.slug,
      plugin_version: validManifest.plugin.version,
      immutable_release_id: UUIDS.release,
      bundle_sha256: SHA_A,
      content_tree_sha256: SHA_B,
      manifest_sha256: SHA_A,
      release_verification_attestation_id: UUIDS.attestation,
      release_verification_attestation_sha256:
        sha256CoreReleaseVerificationAttestationV1(validAttestation),
      backend_entrypoint: 'backend/index.mjs',
      backend_entrypoint_sha256: SHA_A,
      permission_snapshot_sha256: SHA_B,
    } as const
    const permissionSnapshot = {
      snapshot_id: UUIDS.attestation,
      permission_epoch: 3,
      declared: ['plugin.view'],
      installation_grants_sha256: SHA_A,
      actor_scopes: ['plugin.view'],
      platform_limits_sha256: SHA_A,
      effective_capabilities: ['plugin.view'],
      snapshot_sha256: SHA_B,
      created_at: ISSUED_AT,
    } as const
    const invocation = {
      schema_version: 1,
      runtime_api_version: 1,
      dispatch_id: UUIDS.dispatch,
      attempt_id: UUIDS.command,
      handler_key: 'test.health',
      invocation_type: 'test',
      idempotency_requirement: 'required',
      idempotency_key: 'once',
      deadline_at: '2026-08-14T10:05:00.000Z',
      launch_authorization: launch,
      actor: { actor_id: UUIDS.actor, actor_type: 'user', scopes: ['plugin.view'] },
      permission_snapshot: permissionSnapshot,
      settings: {},
      input: {},
    } as const

    const parsedLaunch = RunnerLaunchAuthorizationSchema.parse(launch)
    expectTypeOf(parsedLaunch).toEqualTypeOf<RunnerLaunchAuthorization>()
    expect(
      runnerLaunchAuthorizationV1MatchesReleaseAttestationShape(launch, validAttestation)
    ).toBe(true)
    expect(
      RunnerLaunchAuthorizationSchema.safeParse({
        ...launch,
        backend_entrypoint: '/opt/plugins/backend/index.mjs',
      }).success
    ).toBe(false)
    for (const candidate of [
      { ...launch, plugin_slug: 'other-plugin' },
      { ...launch, plugin_version: '0.2.0' },
      { ...launch, plugin_id: UUIDS.actor },
      { ...launch, plugin_version_id: UUIDS.actor },
      { ...launch, immutable_release_id: UUIDS.actor },
      { ...launch, manifest_sha256: SHA_B },
      { ...launch, content_tree_sha256: SHA_A },
      { ...launch, bundle_sha256: SHA_B },
      { ...launch, release_verification_attestation_id: UUIDS.actor },
      { ...launch, release_verification_attestation_sha256: SHA_A },
    ]) {
      expect(RunnerLaunchAuthorizationSchema.safeParse(candidate).success).toBe(true)
      expect(
        runnerLaunchAuthorizationV1MatchesReleaseAttestationShape(candidate, validAttestation)
      ).toBe(false)
    }
    const launchWithoutSlug = Object.fromEntries(
      Object.entries(launch).filter(([key]) => key !== 'plugin_slug')
    )
    expect(RunnerLaunchAuthorizationSchema.safeParse(launchWithoutSlug).success).toBe(false)
    expect(
      RunnerLaunchAuthorizationSchema.safeParse({ ...launch, plugin_slug: 'Core.Tasks' }).success
    ).toBe(false)
    expect(RunnerLaunchAuthorizationSchema.safeParse({ ...launch, extra: true }).success).toBe(
      false
    )
    const parsedInvocation = PluginInvocationEnvelopeSchema.safeParse(invocation)
    expect(parsedInvocation.success).toBe(true)
    if (parsedInvocation.success) {
      expect(Object.isFrozen(parsedInvocation.data)).toBe(true)
      expect(Object.isFrozen(parsedInvocation.data.actor)).toBe(true)
      expect(Object.isFrozen(parsedInvocation.data.actor.scopes)).toBe(true)
      expect(Object.isFrozen(parsedInvocation.data.permission_snapshot)).toBe(true)
      expect(
        Object.isFrozen(parsedInvocation.data.permission_snapshot.effective_capabilities)
      ).toBe(true)
    }
    expect(
      PluginResultEnvelopeSchema.safeParse({
        schema_version: 1,
        runtime_api_version: 1,
        dispatch_id: UUIDS.dispatch,
        attempt_id: UUIDS.command,
        ok: true,
        result: {},
      }).success
    ).toBe(true)
    expect(
      PluginResultEnvelopeSchema.safeParse({
        schema_version: 1,
        runtime_api_version: 1,
        dispatch_id: UUIDS.dispatch,
        attempt_id: UUIDS.command,
        ok: false,
      }).success
    ).toBe(false)
    expect(
      validatePluginRuntimeRegistry(['test.health'], {
        handlers: { 'test.health': () => ({ ok: true }) },
      })
    ).toEqual({ success: true })
    expect(
      validatePluginRuntimeRegistry(['test.health'], {
        handlers: { testHealth: () => ({ ok: true }) },
      })
    ).toEqual({ success: false, code: 'PLUGIN_HANDLER_MISSING' })
    expect([PLUGIN_CAPABILITY_REQUEST_FD, PLUGIN_CAPABILITY_RESPONSE_FD]).toEqual([3, 4])
    expect([
      MAX_INVOCATION_FRAME_BYTES,
      MAX_RESULT_FRAME_BYTES,
      MAX_CAPABILITY_FRAME_BYTES,
    ]).toEqual([131_072, 262_144, 262_144])
  })

  it('requires tenant-scoped, bounded events and stable error/RPC discriminants', () => {
    const event = {
      specversion: '1.0',
      id: UUIDS.dispatch,
      type: 'core.task.created.v1',
      source: 'sara://core/tasks',
      time: ISSUED_AT,
      tenant_id: UUIDS.tenant,
      correlation_id: UUIDS.session,
      producer: { id: 'core', sequence: 1 },
      data: {},
    }
    expect(PluginEventEnvelopeSchema.safeParse(event).success).toBe(true)
    for (const specversion of ['2.0', '1', '0.3', 1, undefined]) {
      expect(PluginEventEnvelopeSchema.safeParse({ ...event, specversion }).success).toBe(false)
    }
    expect(PluginEventEnvelopeSchema.safeParse({ ...event, tenant_id: null }).success).toBe(false)
    expect(
      PluginEventEnvelopeSchema.safeParse({ ...event, data: 'x'.repeat(128 * 1024) }).success
    ).toBe(false)
    expect(new Set(PluginErrorCodeSchema.options).size).toBe(PluginErrorCodeSchema.options.length)
    expect(
      CapabilityRpcResponseSchema.safeParse({ v: 1, id: 'rpc_12345678', ok: true, result: {} })
        .success
    ).toBe(true)
    expect(
      CapabilityRpcResponseSchema.safeParse({
        v: 1,
        id: 'rpc_12345678',
        ok: false,
        error: { code: 'PLUGIN_CAPABILITY_DENIED', message: 'denied', retryable: false },
      }).success
    ).toBe(true)
    expect(CapabilityMethodSchema.options).toEqual(
      expect.arrayContaining(['runtime.log.v1', 'storage.transaction.v1', 'events.emit.v1'])
    )
  })

  it('admits an optional child-stable operation tag without breaking tag-less requests', () => {
    const tagless = {
      v: 1,
      id: 'rpc_sequence01',
      method: 'runtime.log.v1',
      params: { level: 'info', message: 'tag-less stays valid' },
    } as const
    expect(CapabilityRpcRequestV1Schema.safeParse(tagless).success).toBe(true)
    expect(CapabilityRpcRequestSchema.safeParse(tagless).success).toBe(true)
    expect(
      CapabilityRpcRequestV1Schema.safeParse({ ...tagless, operation_sequence: 1 }).success
    ).toBe(true)
    expect(
      CapabilityRpcRequestV1Schema.safeParse({
        ...tagless,
        operation_sequence: MAX_CAPABILITY_OPERATION_SEQUENCE_V1,
      }).success
    ).toBe(true)
    for (const operationSequence of [
      0,
      -1,
      1.5,
      MAX_CAPABILITY_OPERATION_SEQUENCE_V1 + 1,
      '1',
      null,
    ]) {
      expect(
        CapabilityRpcRequestV1Schema.safeParse({
          ...tagless,
          operation_sequence: operationSequence,
        }).success,
        JSON.stringify(operationSequence)
      ).toBe(false)
    }
    // The envelope stays strict: unknown siblings of the tag remain rejected.
    expect(
      CapabilityRpcRequestV1Schema.safeParse({ ...tagless, operation_sequence: 1, extra: true })
        .success
    ).toBe(false)
  })

  it('separates canonical 32-byte Ed25519 public keys from 64-byte signatures', () => {
    const enrollmentRequest = {
      message_type: 'enrollment_request',
      protocol_version: 1,
      enrollment_token: 'enrollment-token-that-is-at-least-32-bytes',
      public_key_ed25519: ED25519_PUBLIC_KEY,
      host: {
        stable_key: 'host-stable-key',
        name: 'Development Host',
        hostname: 'dev.example.test',
        operating_system: 'linux',
        architecture: 'x64',
        bridge_version: '0.1.0',
        build_sha256: SHA_A,
      },
    } as const
    const enrollmentResponse = {
      message_type: 'enrollment_response',
      protocol_version: 1,
      host_id: UUIDS.host,
      producer_id: `host:${UUIDS.host}`,
      command_key: {
        algorithm: 'ed25519',
        key_id: 'core-command-key',
        public_key_base64: ED25519_PUBLIC_KEY,
      },
      enrolled_at: ISSUED_AT,
      enrollment_token_consumed: true,
    } as const

    expect(HostEnrollmentRequestSchema.safeParse(enrollmentRequest).success).toBe(true)
    expect(HostEnrollmentResponseSchema.safeParse(enrollmentResponse).success).toBe(true)
    expect(
      HostEnrollmentRequestSchema.safeParse({
        ...enrollmentRequest,
        public_key_ed25519: SIGNATURE,
      }).success
    ).toBe(false)
    expect(
      HostEnrollmentResponseSchema.safeParse({
        ...enrollmentResponse,
        command_key: { ...enrollmentResponse.command_key, public_key_base64: 'A'.repeat(44) },
      }).success
    ).toBe(false)
  })

  it('defines a bounded artifact command and canonical payload/signed-body hashes without claiming signature verification', () => {
    const payload = {
      artifact_type: 'test_report',
      canonical_root: 'project_worktree',
      limits: { max_bytes: 262_144 },
      redaction_profile: 'default',
    } as const
    const command = {
      message_type: 'command',
      schema_version: 1,
      command_id: UUIDS.command,
      command_type: 'artifact.collect',
      issued_at: ISSUED_AT,
      expires_at: '2026-08-14T10:05:00.000Z',
      host_id: UUIDS.host,
      project_key: 'sara',
      session_key: null,
      authority: 'operator',
      idempotency_key: 'artifact-once',
      payload,
      payload_sha256: sha256CanonicalJson(payload),
      signed_body_sha256: SHA_A,
      signature_algorithm: 'ed25519',
      key_id: 'core-command-key',
      signature: SIGNATURE,
    } as const
    const signedBodyHash = sha256CanonicalJson(getHostCommandSignedBody(command as any))
    const validCommand = { ...command, signed_body_sha256: signedBodyHash }
    expect(HostCommandEnvelopeSchema.safeParse(validCommand).success).toBe(true)
    expect(
      HostCommandEnvelopeSchema.safeParse({ ...validCommand, session_key: UUIDS.session }).success
    ).toBe(false)
    expect(validateHostCommandHashes(validCommand).success).toBe(true)
    expect(
      validateHostCommandForExecution(validCommand, {
        now: Date.parse('2026-08-14T10:01:00.000Z'),
        hostId: UUIDS.host,
        projectKey: 'sara',
        sessionKey: null,
      }).success
    ).toBe(true)
    expect(
      validateHostCommandForExecution(validCommand, {
        now: Date.parse('2026-08-14T10:01:00.000Z'),
        hostId: UUIDS.host,
        projectKey: 'sara',
        sessionKey: UUIDS.session,
      })
    ).toEqual({ success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' })
    expect(
      validateHostCommandForExecution(validCommand, {
        now: Date.parse(validCommand.expires_at),
        hostId: UUIDS.host,
        projectKey: 'sara',
      })
    ).toEqual({ success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' })
    expect(
      validateHostCommandForExecution(validCommand, {
        now: Date.parse('2026-08-14T10:01:00.000Z'),
        hostId: UUIDS.actor,
        projectKey: 'sara',
      })
    ).toEqual({ success: false, code: 'PLUGIN_HOST_MISMATCH' })
    expect(validateHostCommandHashes({ ...validCommand, payload_sha256: SHA_A })).toEqual({
      success: false,
      code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID',
    })
    expect(
      HostCommandEnvelopeSchema.safeParse({ ...validCommand, payload: { paths: ['/etc/passwd'] } })
        .success
    ).toBe(false)

    const sessionPayload = {
      message_type: 'instruction',
      body: 'Continue with the bounded task.',
      structured_payload: {},
      requires_ack: true,
    } as const
    const sessionCommandPlaceholder = {
      ...command,
      command_type: 'session.message',
      session_key: UUIDS.session,
      payload: sessionPayload,
      payload_sha256: sha256CanonicalJson(sessionPayload),
    } as const
    const sessionCommand = {
      ...sessionCommandPlaceholder,
      signed_body_sha256: sha256CanonicalJson(
        getHostCommandSignedBody(sessionCommandPlaceholder as any)
      ),
    }
    expect(HostCommandEnvelopeSchema.safeParse(sessionCommand).success).toBe(true)
    expect(
      HostCommandEnvelopeSchema.safeParse({ ...sessionCommand, session_key: null }).success
    ).toBe(false)
    expect(
      validateHostCommandForExecution(sessionCommand, {
        now: Date.parse('2026-08-14T10:01:00.000Z'),
        hostId: UUIDS.host,
        projectKey: 'sara',
      })
    ).toEqual({ success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' })
    expect(
      validateHostCommandForExecution(sessionCommand, {
        now: Date.parse('2026-08-14T10:01:00.000Z'),
        hostId: UUIDS.host,
        projectKey: 'sara',
        sessionKey: UUIDS.session,
      }).success
    ).toBe(true)
    expect(
      HostCommandEnvelopeSchema.safeParse({
        ...sessionCommand,
        command_type: 'handoff.request',
        session_key: null,
        payload: { format: 'markdown', max_bytes: 1024 },
      }).success
    ).toBe(false)

    for (const [commandType, targetedPayload] of [
      ['session.pause', { reason: 'pause', grace_ms: 0 }],
      ['session.resume', { reason: 'resume', grace_ms: 0 }],
      ['session.stop', { reason: 'stop', grace_ms: 1000 }],
      ['session.snapshot', { reason: 'snapshot' }],
      ['handoff.request', { format: 'markdown', max_bytes: 1024 }],
    ] as const) {
      const targetedCommand = {
        ...command,
        command_type: commandType,
        session_key: UUIDS.session,
        payload: targetedPayload,
      }
      expect(HostCommandEnvelopeSchema.safeParse(targetedCommand).success, commandType).toBe(true)
      expect(
        HostCommandEnvelopeSchema.safeParse({ ...targetedCommand, session_key: null }).success,
        commandType
      ).toBe(false)
    }

    for (const [commandType, projectPayload] of [
      ['inventory.refresh', { scope: 'all' }],
      ['adapter.probe', { engine: 'codex' }],
      [
        'session.start',
        {
          engine: 'codex',
          workspace_key: 'workspace',
          worktree_key: 'worktree',
          objective: 'Run the bounded task.',
          mode: 'headless',
          profile_key: 'default',
          claims: [],
        },
      ],
      ['artifact.collect', payload],
    ] as const) {
      const projectCommand = {
        ...command,
        command_type: commandType,
        session_key: null,
        payload: projectPayload,
      }
      expect(HostCommandEnvelopeSchema.safeParse(projectCommand).success, commandType).toBe(true)
      expect(
        HostCommandEnvelopeSchema.safeParse({
          ...projectCommand,
          session_key: UUIDS.session,
        }).success,
        commandType
      ).toBe(false)
    }
  })

  it('binds authenticated heartbeat and event batches to one host with canonical hashes and ordered unique events', () => {
    const authBase = {
      protocol_version: 1,
      host_id: UUIDS.host,
      method: 'POST',
      timestamp_unix_ms: Date.parse(ISSUED_AT),
      nonce: 'host_nonce_1234567890',
      signature_algorithm: 'ed25519',
      key_id: 'host-key-1',
      signature: SIGNATURE,
    } as const
    const heartbeatBody = {
      message_type: 'heartbeat',
      host_id: UUIDS.host,
      sent_at: ISSUED_AT,
      status: 'ready',
      bridge_version: '0.1.0',
      build_sha256: SHA_A,
      uptime_seconds: 60,
      active_projects: 2,
      active_sessions: 1,
      spool_depth: 0,
      last_inventory_at: ISSUED_AT,
      clock_offset_ms: 0,
      error_summary: null,
    } as const
    const heartbeat = {
      ...heartbeatBody,
      auth: {
        ...authBase,
        path: '/bridge/v1/heartbeat',
        body_sha256: sha256CanonicalJson(heartbeatBody),
      },
    }
    expect(HostHeartbeatSchema.safeParse(heartbeat).success).toBe(true)
    expect(
      validateHostAuthenticatedMessageIntegrity(heartbeat, Date.parse(ISSUED_AT)).success
    ).toBe(true)
    expect(HostHeartbeatSchema.safeParse({ ...heartbeat, host_id: UUIDS.actor }).success).toBe(
      false
    )
    expect(
      validateHostAuthenticatedMessageIntegrity(
        { ...heartbeat, status: 'busy' },
        Date.parse(ISSUED_AT)
      )
    ).toEqual({ success: false, code: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' })

    const event = (sequence: number, eventId: string) => ({
      schema_version: 1,
      event_id: eventId,
      event_type: 'session.observed.v1',
      occurred_at: ISSUED_AT,
      producer: {
        host_id: UUIDS.host,
        producer_id: `host:${UUIDS.host}`,
        sequence,
        bridge_version: '0.1.0',
      },
      project_key: 'sara',
      correlation_id: UUIDS.session,
      data: {},
    })
    const batchBody = {
      message_type: 'event_batch',
      batch_id: UUIDS.publication,
      host_id: UUIDS.host,
      sent_at: ISSUED_AT,
      events: [event(1, 'event_0000000000000001'), event(2, 'event_0000000000000002')],
    } as const
    const batch = {
      ...batchBody,
      auth: {
        ...authBase,
        path: '/bridge/v1/events',
        body_sha256: sha256CanonicalJson(batchBody as never),
      },
    }
    expect(HostEventBatchSchema.safeParse(batch).success).toBe(true)
    expect(validateHostAuthenticatedMessageIntegrity(batch, Date.parse(ISSUED_AT)).success).toBe(
      true
    )
    expect(
      HostEventBatchSchema.safeParse({
        ...batch,
        events: [event(2, 'event_0000000000000001'), event(1, 'event_0000000000000001')],
      }).success
    ).toBe(false)
    const foreignHostEvent = event(1, 'event_0000000000000003')
    expect(
      HostEventBatchSchema.safeParse({
        ...batch,
        events: [
          {
            ...foreignHostEvent,
            producer: { ...foreignHostEvent.producer, host_id: UUIDS.actor },
          },
        ],
      }).success
    ).toBe(false)
    expect(HostEventSchema.safeParse(event(0, 'event_0000000000000004')).success).toBe(false)
    expect(HostEventSchema.safeParse(event(1, 'event_0000000000000004')).success).toBe(true)
  })

  it('hashes the validated complete HostEvent v1 envelope canonically', () => {
    const hostEvent = {
      schema_version: 1,
      event_id: 'event_0000000000000001',
      event_type: 'session.observed.v1',
      occurred_at: ISSUED_AT,
      producer: {
        host_id: UUIDS.host,
        producer_id: `host:${UUIDS.host}`,
        sequence: 1,
        bridge_version: '0.1.0',
      },
      project_key: 'sara',
      correlation_id: UUIDS.session,
      causation_id: null,
      data: { zeta: 'last', alpha: 1 },
    } as const

    expect(sha256HostEventV1(hostEvent)).toBe(
      '70846fd0b3f6b287da8f59b199dd571b0415d59ef955cf47242256833827c760'
    )
    expect(
      sha256HostEventV1({
        data: { alpha: 1, zeta: 'last' },
        causation_id: null,
        correlation_id: UUIDS.session,
        project_key: 'sara',
        producer: {
          bridge_version: '0.1.0',
          sequence: 1,
          producer_id: `host:${UUIDS.host}`,
          host_id: UUIDS.host,
        },
        occurred_at: ISSUED_AT,
        event_type: 'session.observed.v1',
        event_id: 'event_0000000000000001',
        schema_version: 1,
      })
    ).toBe(sha256HostEventV1(hostEvent))
    expect(sha256HostEventV1({ ...hostEvent, correlation_id: UUIDS.actor })).not.toBe(
      sha256HostEventV1(hostEvent)
    )
    expect(() => sha256HostEventV1(JSON.stringify(hostEvent) as never)).toThrow()
    expect(() => sha256HostEventV1(hostEvent.data as never)).toThrow()
    expect(() => sha256HostEventV1({ ...hostEvent, event_type: undefined } as never)).toThrow()
  })

  it('validates ACK/reconciliation provenance and state-specific command result variants', () => {
    const ackPlaceholder = {
      message_type: 'event_batch_ack',
      batch_id: UUIDS.publication,
      host_id: UUIDS.host,
      accepted: ['event_0000000000000001'],
      duplicates: ['event_0000000000000002'],
      rejected: [],
      highest_contiguous_sequence: 2,
      missing_sequences: [4],
      received_at: ISSUED_AT,
      signed_body_sha256: SHA_A,
      signature_algorithm: 'ed25519',
      key_id: 'core-command-key',
      signature: SIGNATURE,
    } as const
    const ack = {
      ...ackPlaceholder,
      signed_body_sha256: sha256CanonicalJson(
        getHostServerResponseSignedBody(ackPlaceholder as any)
      ),
    }
    expect(HostBatchAckSchema.safeParse(ack).success).toBe(true)
    expect(validateHostServerResponseHash(ack).success).toBe(true)
    expect(HostBatchAckSchema.safeParse({ ...ack, missing_sequences: [2] }).success).toBe(false)
    const initialAckPlaceholder = {
      ...ackPlaceholder,
      accepted: [],
      duplicates: [],
      highest_contiguous_sequence: 0,
      missing_sequences: [1],
    } as const
    const initialAck = {
      ...initialAckPlaceholder,
      signed_body_sha256: sha256CanonicalJson(
        getHostServerResponseSignedBody(initialAckPlaceholder as any)
      ),
    }
    expect(HostBatchAckSchema.safeParse(initialAck).success).toBe(true)
    expect(HostBatchAckSchema.safeParse({ ...initialAck, missing_sequences: [0] }).success).toBe(
      false
    )

    const reconciliationPlaceholder = {
      message_type: 'reconciliation_response',
      reconciliation_id: UUIDS.attestation,
      host_id: UUIDS.host,
      reconciled_at: ISSUED_AT,
      authoritative_highest_contiguous_sequence: 2,
      resend_sequences: [3, 4],
      stale_event_ids: ['event_0000000000000009'],
      provenance: {
        reconciler_instance_id: UUIDS.issuer,
        event_ledger_head_sha256: SHA_A,
        command_ledger_head_sha256: SHA_B,
      },
      signed_body_sha256: SHA_A,
      signature_algorithm: 'ed25519',
      key_id: 'core-command-key',
      signature: SIGNATURE,
    } as const
    const reconciliation = {
      ...reconciliationPlaceholder,
      signed_body_sha256: sha256CanonicalJson(
        getHostServerResponseSignedBody(reconciliationPlaceholder as any)
      ),
    }
    expect(HostReconciliationResponseSchema.safeParse(reconciliation).success).toBe(true)
    expect(validateHostServerResponseHash(reconciliation).success).toBe(true)
    expect(
      HostReconciliationResponseSchema.safeParse({ ...reconciliation, resend_sequences: [2] })
        .success
    ).toBe(false)
    const initialReconciliationPlaceholder = {
      ...reconciliationPlaceholder,
      authoritative_highest_contiguous_sequence: 0,
      resend_sequences: [1],
    } as const
    const initialReconciliation = {
      ...initialReconciliationPlaceholder,
      signed_body_sha256: sha256CanonicalJson(
        getHostServerResponseSignedBody(initialReconciliationPlaceholder as any)
      ),
    }
    expect(HostReconciliationResponseSchema.safeParse(initialReconciliation).success).toBe(true)
    expect(
      HostReconciliationResponseSchema.safeParse({
        ...initialReconciliation,
        resend_sequences: [0],
      }).success
    ).toBe(false)

    const reconciliationRequest = {
      message_type: 'reconciliation_request',
      auth: {
        protocol_version: 1,
        host_id: UUIDS.host,
        method: 'POST',
        path: '/bridge/v1/reconcile',
        timestamp_unix_ms: Date.parse(ISSUED_AT),
        nonce: 'host_nonce_1234567890',
        body_sha256: SHA_A,
        signature_algorithm: 'ed25519',
        key_id: 'host-key',
        signature: SIGNATURE,
      },
      reconciliation_id: UUIDS.attestation,
      host_id: UUIDS.host,
      requested_at: ISSUED_AT,
      last_acknowledged_sequence: 2,
      next_local_sequence: 3,
      pending_event_ids: ['event_0000000000000003'],
      last_completed_command_id: null,
    } as const
    expect(HostReconciliationRequestSchema.safeParse(reconciliationRequest).success).toBe(true)
    expect(
      HostReconciliationRequestSchema.safeParse({
        ...reconciliationRequest,
        last_acknowledged_sequence: 0,
        next_local_sequence: 1,
      }).success
    ).toBe(true)
    expect(
      HostReconciliationRequestSchema.safeParse({
        ...reconciliationRequest,
        next_local_sequence: 2,
      }).success
    ).toBe(false)

    const resultBase = {
      message_type: 'command_result',
      auth: {
        protocol_version: 1,
        host_id: UUIDS.host,
        method: 'POST',
        path: '/bridge/v1/commands/result',
        timestamp_unix_ms: Date.parse(ISSUED_AT),
        nonce: 'host_nonce_1234567890',
        body_sha256: SHA_A,
        signature_algorithm: 'ed25519',
        key_id: 'host-key',
        signature: SIGNATURE,
      },
      host_id: UUIDS.host,
      command_id: UUIDS.command,
      command_payload_sha256: SHA_A,
      idempotency_key: 'command-once',
      received_at: ISSUED_AT,
      updated_at: ISSUED_AT,
    } as const
    expect(
      HostCommandResultSchema.safeParse({ ...resultBase, status: 'accepted', progress: null })
        .success
    ).toBe(true)
    expect(
      HostCommandResultSchema.safeParse({
        ...resultBase,
        status: 'succeeded',
        result: { delivered: true },
        result_sha256: sha256CanonicalJson({ delivered: true }),
        completed_at: ISSUED_AT,
      }).success
    ).toBe(true)
    expect(
      HostCommandResultSchema.safeParse({
        ...resultBase,
        status: 'failed',
        completed_at: ISSUED_AT,
      }).success
    ).toBe(false)
  })
})
