import { z } from 'zod'
import { DetachedBundleSignatureV1Schema, sha256BundleSignaturePayloadV1 } from './bundle-integrity'
import { sha256CanonicalJson } from './canonical-json'
import {
  BundleRelativePathSchema,
  HandlerKeySchema,
  IdempotencySchema,
  InvocationTypeSchema,
  JsonValueSchema,
  Node22RangeSchema,
  NormalizedUiRouteSchema,
  PermissionKeySchema,
  PluginSlugSchema,
  SemverSchema,
  Sha256Schema,
  SqlBundleRelativePathSchema,
  TimestampSchema,
  UuidSchema,
  type JsonValue,
} from './common'
import {
  JsonSchemaDocumentSchema,
  JsonSchemaDocumentStructuralSchema,
  validateJsonSchemaDefault,
  validateJsonSchemaDocument,
} from './json-schema-values'

const UniqueKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/)
  .max(160)

export const PLUGIN_MANIFEST_SEMANTIC_RULES = {
  hookShape: 'SARA-MANIFEST-SEM-001',
  gatewayAuthentication: 'SARA-MANIFEST-SEM-002',
  uniqueDeclarations: 'SARA-MANIFEST-SEM-003',
  handlerReferences: 'SARA-MANIFEST-SEM-004',
  permissionReferences: 'SARA-MANIFEST-SEM-005',
  secretReferences: 'SARA-MANIFEST-SEM-006',
  embeddedJsonSchemas: 'SARA-MANIFEST-SEM-007',
  settingsDefaults: 'SARA-MANIFEST-SEM-008',
} as const

export type PluginManifestSemanticRuleId =
  (typeof PLUGIN_MANIFEST_SEMANTIC_RULES)[keyof typeof PLUGIN_MANIFEST_SEMANTIC_RULES]

const addSemanticIssue = (
  ctx: z.RefinementCtx,
  message: 'PLUGIN_MANIFEST_REFERENCE_INVALID' | 'PLUGIN_JSON_SCHEMA_INVALID',
  ruleId: PluginManifestSemanticRuleId,
  path: (string | number)[]
): void => {
  ctx.addIssue({
    code: 'custom',
    message,
    path,
    params: { semantic_rule_id: ruleId },
  })
}

export const PluginHandlerSchema = z
  .object({
    key: HandlerKeySchema,
    export: z.string().regex(/^[A-Za-z_$][\w$]*$/),
    invocation_types: z.array(InvocationTypeSchema).min(1),
    idempotency: IdempotencySchema,
    timeout_ms: z.number().int().min(100).max(120_000).optional(),
    concurrency_key: z.string().min(1).max(200).optional(),
  })
  .strict()
export type PluginHandler = z.infer<typeof PluginHandlerSchema>

export const PluginPermissionStructuralSchema = z
  .object({
    key: PermissionKeySchema,
    required: z.boolean(),
    reason_i18n_key: z.string().min(1).max(200),
    constraints_schema: JsonSchemaDocumentStructuralSchema.optional(),
  })
  .strict()

export const PluginPermissionSchema = PluginPermissionStructuralSchema.extend({
  constraints_schema: JsonSchemaDocumentSchema.optional(),
}).strict()

export const PluginHookStructuralSchema = z
  .object({
    hook_type: z.enum([
      'ON_TEST',
      'ON_WEBHOOK',
      'ON_SCHEDULE',
      'ON_CORE_EVENT',
      'ON_PLUGIN_UI_REQUEST',
      'ON_PLUGIN_COMMAND',
      'ON_INSTALL',
      'ON_ACTIVATE',
      'ON_DEACTIVATE',
      'ON_UNINSTALL',
    ]),
    handler: HandlerKeySchema,
    event_pattern: z.string().min(1).max(240).optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    schedule: z
      .object({
        key: UniqueKeySchema,
        cron: z.string().min(1).max(200),
        timezone: z.string().min(1).max(100),
        misfire_policy: z.enum(['skip', 'run_once']),
        concurrency_policy: z.enum(['allow', 'forbid', 'replace']),
      })
      .strict()
      .optional(),
  })
  .strict()

export const PluginHookSchema = PluginHookStructuralSchema.superRefine((hook, ctx) => {
  if ((hook.hook_type === 'ON_CORE_EVENT') !== (hook.event_pattern !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'PLUGIN_MANIFEST_REFERENCE_INVALID',
      path: ['event_pattern'],
    })
  }
  if ((hook.hook_type === 'ON_SCHEDULE') !== (hook.schedule !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'PLUGIN_MANIFEST_REFERENCE_INVALID',
      path: ['schedule'],
    })
  }
})

export const PluginGatewayRouteStructuralSchema = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: NormalizedUiRouteSchema,
    handler: HandlerKeySchema,
    exposure: z.enum(['ui_session', 'public_webhook', 'companion']),
    auth_profile: z.enum(['ui_session', 'none', 'bearer', 'hmac_sha256', 'host_ed25519']),
    body_limit_bytes: z.number().int().min(1024).max(1_048_576),
    sync_ack: z.boolean().optional(),
  })
  .strict()

export const PluginGatewayRouteSchema = PluginGatewayRouteStructuralSchema.superRefine(
  (route, ctx) => {
    const allowed =
      (route.exposure === 'ui_session' && route.auth_profile === 'ui_session') ||
      (route.exposure === 'public_webhook' &&
        ['none', 'bearer', 'hmac_sha256'].includes(route.auth_profile)) ||
      (route.exposure === 'companion' && route.auth_profile === 'host_ed25519')
    if (!allowed)
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_MANIFEST_REFERENCE_INVALID',
        path: ['auth_profile'],
      })
  }
)

export const PluginUiSurfaceSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
      .max(80),
    kind: z.enum(['nav', 'page', 'settings', 'dashboard', 'badge', 'command']),
    route: NormalizedUiRouteSchema,
    entrypoint: BundleRelativePathSchema,
    label_i18n_key: z.string().min(1).max(200),
    icon_key: z.string().min(1).max(80).optional(),
    required_scope: PermissionKeySchema,
    sort_order: z.number().int().min(-1000).max(1000).optional(),
    /**
     * The handlers this surface may invoke through the product host's surface-invoke route
     * (`POST /api/plugins/installations/:id/surfaces/:key/invoke`). Absent or empty: the surface
     * can invoke nothing. Each one must be declared with the `ui_request` invocation type.
     */
    handlers: z.array(HandlerKeySchema).max(50).optional(),
  })
  .strict()

export const PluginMigrationSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-z0-9_-]+$/)
      .max(160),
    path: SqlBundleRelativePathSchema,
    sha256: Sha256Schema,
    destructive: z.boolean(),
  })
  .strict()

/**
 * One declared migration, as consumers read it back off a manifest.
 *
 * The schema existed without this alias, so every caller that wanted the shape had to re-derive it
 * or import the schema and infer — and one that wrote the import the obvious way did not compile.
 */
export type PluginMigration = z.infer<typeof PluginMigrationSchema>

const SecretDeclarationSchema = z
  .object({
    key: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]+$/)
      .max(160),
    required: z.boolean(),
    label_i18n_key: z.string().min(1).max(200),
    usage: z.array(HandlerKeySchema).min(1),
  })
  .strict()

const hasDuplicates = (values: readonly string[]): boolean => new Set(values).size !== values.length

export const PluginManifestStructuralSchema = z
  .object({
    schema_version: z.literal('1'),
    plugin: z
      .object({
        slug: PluginSlugSchema,
        name: z.string().min(1).max(200),
        version: SemverSchema,
        api_version: z.literal('1'),
        publisher: z.string().min(1).max(200),
        description: z.string().max(2000).optional(),
        license: z.string().max(100).optional(),
        homepage: z.string().url().optional(),
      })
      .strict(),
    backend: z
      .object({ entrypoint: BundleRelativePathSchema, node_range: Node22RangeSchema })
      .strict(),
    runtime: z
      .object({
        timeout_ms: z.number().int().min(100).max(120_000),
        max_concurrency: z.number().int().min(1).max(20),
        max_attempts: z.number().int().min(1).max(10),
        result_limit_bytes: z.number().int().min(1024).max(262_144),
      })
      .strict(),
    handlers: z.array(PluginHandlerSchema).min(1).max(200),
    permissions: z.array(PluginPermissionStructuralSchema).max(200),
    hooks: z.array(PluginHookStructuralSchema).max(200),
    gateway_routes: z.array(PluginGatewayRouteStructuralSchema).max(200),
    ui: z
      .object({
        surfaces: z.array(PluginUiSurfaceSchema).max(100),
        translations: z.record(
          z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/),
          BundleRelativePathSchema
        ),
      })
      .strict(),
    settings: z
      .object({
        schema: JsonSchemaDocumentStructuralSchema,
        defaults: z.record(z.string(), JsonValueSchema),
      })
      .strict(),
    secrets: z.array(SecretDeclarationSchema).max(200),
    storage: z.object({ migrations: z.array(PluginMigrationSchema).max(200) }).strict(),
  })
  .strict()

export const PluginManifestSchema = PluginManifestStructuralSchema.superRefine((manifest, ctx) => {
  const handlerKeys = manifest.handlers.map(({ key }) => key)
  const handlerSet = new Set(handlerKeys)
  const permissionSet = new Set(manifest.permissions.map(({ key }) => key))
  const handlerByKey = new Map(manifest.handlers.map((handler) => [handler.key, handler]))
  const reportDuplicate = (path: (string | number)[], values: readonly string[]): void => {
    if (hasDuplicates(values))
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.uniqueDeclarations,
        path
      )
  }

  reportDuplicate(['handlers'], handlerKeys)
  reportDuplicate(
    ['permissions'],
    manifest.permissions.map(({ key }) => key)
  )
  reportDuplicate(
    ['hooks'],
    manifest.hooks.map(
      (hook) =>
        `${hook.hook_type}:${hook.handler}:${hook.event_pattern ?? hook.schedule?.key ?? ''}`
    )
  )
  reportDuplicate(
    ['gateway_routes'],
    manifest.gateway_routes.map((route) => `${route.method}:${route.path}`)
  )
  reportDuplicate(
    ['ui', 'surfaces'],
    manifest.ui.surfaces.map(({ key }) => key)
  )
  reportDuplicate(
    ['ui', 'surfaces'],
    manifest.ui.surfaces.map(({ route }) => route)
  )
  reportDuplicate(
    ['secrets'],
    manifest.secrets.map(({ key }) => key)
  )
  reportDuplicate(
    ['storage', 'migrations'],
    manifest.storage.migrations.map(({ key }) => key)
  )
  reportDuplicate(
    ['storage', 'migrations'],
    manifest.storage.migrations.map(({ path }) => path)
  )

  for (const [index, hook] of manifest.hooks.entries()) {
    if ((hook.hook_type === 'ON_CORE_EVENT') !== (hook.event_pattern !== undefined)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.hookShape,
        ['hooks', index, 'event_pattern']
      )
    }
    if ((hook.hook_type === 'ON_SCHEDULE') !== (hook.schedule !== undefined)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.hookShape,
        ['hooks', index, 'schedule']
      )
    }
    if (!handlerSet.has(hook.handler)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences,
        ['hooks', index, 'handler']
      )
    }
    const expectedInvocation = {
      ON_TEST: 'test',
      ON_WEBHOOK: 'webhook',
      ON_SCHEDULE: 'schedule',
      ON_CORE_EVENT: 'core_event',
      ON_PLUGIN_UI_REQUEST: 'ui_request',
      ON_PLUGIN_COMMAND: 'plugin_command',
      ON_INSTALL: 'lifecycle',
      ON_ACTIVATE: 'lifecycle',
      ON_DEACTIVATE: 'lifecycle',
      ON_UNINSTALL: 'lifecycle',
    }[hook.hook_type] as z.infer<typeof InvocationTypeSchema>
    if (!handlerByKey.get(hook.handler)?.invocation_types.includes(expectedInvocation)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences,
        ['hooks', index, 'handler']
      )
    }
  }
  for (const [index, route] of manifest.gateway_routes.entries()) {
    const authenticationMatchesExposure =
      (route.exposure === 'ui_session' && route.auth_profile === 'ui_session') ||
      (route.exposure === 'public_webhook' &&
        ['none', 'bearer', 'hmac_sha256'].includes(route.auth_profile)) ||
      (route.exposure === 'companion' && route.auth_profile === 'host_ed25519')
    if (!authenticationMatchesExposure) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.gatewayAuthentication,
        ['gateway_routes', index, 'auth_profile']
      )
    }
    if (!handlerSet.has(route.handler)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences,
        ['gateway_routes', index, 'handler']
      )
    }
    const expectedInvocation = route.exposure === 'ui_session' ? 'ui_request' : 'webhook'
    if (!handlerByKey.get(route.handler)?.invocation_types.includes(expectedInvocation)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences,
        ['gateway_routes', index, 'handler']
      )
    }
  }
  for (const [index, surface] of manifest.ui.surfaces.entries()) {
    if (!permissionSet.has(surface.required_scope)) {
      addSemanticIssue(
        ctx,
        'PLUGIN_MANIFEST_REFERENCE_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.permissionReferences,
        ['ui', 'surfaces', index, 'required_scope']
      )
    }
    const surfaceHandlers = surface.handlers ?? []
    reportDuplicate(['ui', 'surfaces', index, 'handlers'], surfaceHandlers)
    for (const [handlerIndex, handlerKey] of surfaceHandlers.entries()) {
      if (!handlerByKey.get(handlerKey)?.invocation_types.includes('ui_request')) {
        addSemanticIssue(
          ctx,
          'PLUGIN_MANIFEST_REFERENCE_INVALID',
          PLUGIN_MANIFEST_SEMANTIC_RULES.handlerReferences,
          ['ui', 'surfaces', index, 'handlers', handlerIndex]
        )
      }
    }
  }
  for (const [secretIndex, secret] of manifest.secrets.entries()) {
    for (const [usageIndex, handler] of secret.usage.entries()) {
      if (!handlerSet.has(handler)) {
        addSemanticIssue(
          ctx,
          'PLUGIN_MANIFEST_REFERENCE_INVALID',
          PLUGIN_MANIFEST_SEMANTIC_RULES.secretReferences,
          ['secrets', secretIndex, 'usage', usageIndex]
        )
      }
    }
  }

  for (const [index, permission] of manifest.permissions.entries()) {
    if (
      permission.constraints_schema &&
      !validateJsonSchemaDocument(permission.constraints_schema).success
    ) {
      addSemanticIssue(
        ctx,
        'PLUGIN_JSON_SCHEMA_INVALID',
        PLUGIN_MANIFEST_SEMANTIC_RULES.embeddedJsonSchemas,
        ['permissions', index, 'constraints_schema']
      )
    }
  }

  if (!validateJsonSchemaDocument(manifest.settings.schema).success) {
    addSemanticIssue(
      ctx,
      'PLUGIN_JSON_SCHEMA_INVALID',
      PLUGIN_MANIFEST_SEMANTIC_RULES.embeddedJsonSchemas,
      ['settings', 'schema']
    )
    return
  }
  const defaults = validateJsonSchemaDefault(manifest.settings.schema, manifest.settings.defaults)
  if (!defaults.success) {
    addSemanticIssue(ctx, defaults.code, PLUGIN_MANIFEST_SEMANTIC_RULES.settingsDefaults, [
      'settings',
      'defaults',
    ])
  }
})
export type PluginManifest = z.infer<typeof PluginManifestSchema>

export interface PluginManifestValidationIssue {
  readonly path: readonly (string | number)[]
  readonly message: string
  readonly semantic_rule_id?: PluginManifestSemanticRuleId
}

export type PluginManifestValidationResult =
  | {
      readonly success: true
      readonly phase: 'complete'
      readonly activation_eligible: true
      readonly data: PluginManifest
    }
  | {
      readonly success: false
      readonly phase: 'structural' | 'semantic'
      readonly activation_eligible: false
      readonly code:
        | 'PLUGIN_VALIDATION_FAILED'
        | 'PLUGIN_MANIFEST_REFERENCE_INVALID'
        | 'PLUGIN_JSON_SCHEMA_INVALID'
      readonly semantic_rule_ids: readonly PluginManifestSemanticRuleId[]
      readonly issues: readonly PluginManifestValidationIssue[]
    }

const normalizeManifestIssues = (
  issues: readonly {
    readonly message: string
    readonly path: readonly PropertyKey[]
    readonly params?: Record<string, unknown>
  }[]
): readonly PluginManifestValidationIssue[] =>
  issues.map((issue) => {
    const ruleId = issue.params?.semantic_rule_id
    return {
      path: issue.path.map((segment) =>
        typeof segment === 'string' || typeof segment === 'number' ? segment : String(segment)
      ),
      message: issue.message,
      ...(typeof ruleId === 'string' &&
      Object.values(PLUGIN_MANIFEST_SEMANTIC_RULES).includes(ruleId as PluginManifestSemanticRuleId)
        ? { semantic_rule_id: ruleId as PluginManifestSemanticRuleId }
        : {}),
    }
  })

/**
 * The activation boundary for manifests. Phase one validates the representable JSON structure;
 * phase two enforces embedded JSON Schemas, defaults, uniqueness, and cross-references.
 */
export const validatePluginManifestForActivation = (
  value: unknown
): PluginManifestValidationResult => {
  const structural = PluginManifestStructuralSchema.safeParse(value)
  if (!structural.success) {
    return {
      success: false,
      phase: 'structural',
      activation_eligible: false,
      code: 'PLUGIN_VALIDATION_FAILED',
      semantic_rule_ids: [],
      issues: normalizeManifestIssues(structural.error.issues),
    }
  }

  const semantic = PluginManifestSchema.safeParse(structural.data)
  if (!semantic.success) {
    const issues = normalizeManifestIssues(semantic.error.issues)
    const semanticRuleIds = [
      ...new Set(
        issues.flatMap(({ semantic_rule_id: ruleId }) => (ruleId === undefined ? [] : [ruleId]))
      ),
    ]
    const firstCode = issues.find(
      ({ message }) =>
        message === 'PLUGIN_JSON_SCHEMA_INVALID' || message === 'PLUGIN_MANIFEST_REFERENCE_INVALID'
    )?.message
    return {
      success: false,
      phase: 'semantic',
      activation_eligible: false,
      code:
        firstCode === 'PLUGIN_JSON_SCHEMA_INVALID'
          ? firstCode
          : 'PLUGIN_MANIFEST_REFERENCE_INVALID',
      semantic_rule_ids: semanticRuleIds,
      issues,
    }
  }

  return {
    success: true,
    phase: 'complete',
    activation_eligible: true,
    data: semantic.data,
  }
}

export const CoreReleaseVerificationAttestationSchema = z
  .object({
    attestation_version: z.literal(1),
    attestation_type: z.literal('sara.core.release-verification'),
    attestation_id: UuidSchema,
    issuer: z.literal('sara-core'),
    issuer_instance_id: UuidSchema,
    release_id: UuidSchema,
    plugin_id: UuidSchema,
    plugin_version_id: UuidSchema,
    plugin_slug: PluginSlugSchema,
    plugin_version: SemverSchema,
    bundle_sha256: Sha256Schema,
    content_tree_sha256: Sha256Schema,
    manifest_sha256: Sha256Schema,
    sbom_sha256: Sha256Schema,
    build_report_sha256: Sha256Schema,
    detached_bundle_signature: DetachedBundleSignatureV1Schema,
    publisher_signature_signed_at: TimestampSchema,
    verification: z
      .object({
        outcome: z.literal('verified'),
        verified_at: TimestampSchema,
        bundle_integrity_verified: z.literal(true),
        signature_verified: z.literal(true),
        sbom_verified: z.literal(true),
        build_provenance_verified: z.literal(true),
        trust_store: z
          .object({
            store_id: z.string().min(1).max(200),
            revision: z.string().min(1).max(200),
            root_sha256: Sha256Schema,
            key_record_sha256: Sha256Schema,
          })
          .strict(),
      })
      .strict(),
    publication: z
      .object({
        ui_content_root: z.string().regex(/^sha256\/[a-f0-9]{64}$/),
        ui_content_sha256: Sha256Schema,
        immutable: z.literal(true),
        atomic: z.literal(true),
        in_place_mutation: z.literal(false),
        publication_id: UuidSchema,
        publisher_instance_id: UuidSchema,
        published_at: TimestampSchema,
        atomic_switch_sha256: Sha256Schema,
      })
      .strict(),
    produced_at: TimestampSchema,
  })
  .strict()
  .superRefine((attestation, ctx) => {
    const signature = attestation.detached_bundle_signature
    const signedPayload = signature.payload
    const signedIdentityFields = [
      ['plugin_slug', attestation.plugin_slug, signedPayload.plugin_slug],
      ['plugin_version', attestation.plugin_version, signedPayload.plugin_version],
      ['manifest_sha256', attestation.manifest_sha256, signedPayload.manifest_sha256],
      ['content_tree_sha256', attestation.content_tree_sha256, signedPayload.content_tree_sha256],
      ['bundle_sha256', attestation.bundle_sha256, signedPayload.bundle_sha256],
    ] as const
    for (const [field, reviewedValue, signedValue] of signedIdentityFields) {
      if (reviewedValue !== signedValue) {
        ctx.addIssue({
          code: 'custom',
          message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
          path: ['detached_bundle_signature', 'payload', field],
        })
      }
    }
    if (sha256BundleSignaturePayloadV1(signedPayload) !== signature.payload_sha256) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
        path: ['detached_bundle_signature', 'payload_sha256'],
      })
    }
    if (attestation.publication.ui_content_sha256 !== attestation.content_tree_sha256) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
        path: ['publication', 'ui_content_sha256'],
      })
    }
    if (attestation.publication.ui_content_root !== `sha256/${attestation.content_tree_sha256}`) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
        path: ['publication', 'ui_content_root'],
      })
    }
    const producedAt = Date.parse(attestation.produced_at)
    const signedAt = Date.parse(attestation.publisher_signature_signed_at)
    const verifiedAt = Date.parse(attestation.verification.verified_at)
    const publishedAt = Date.parse(attestation.publication.published_at)
    if (!(signedAt <= verifiedAt && verifiedAt <= publishedAt && publishedAt <= producedAt)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
        path: ['produced_at'],
      })
    }
  })
  .readonly()
export type CoreReleaseVerificationAttestation = z.infer<
  typeof CoreReleaseVerificationAttestationSchema
>

/**
 * Canonical digest of the whole strict Core attestation. This is a binding primitive only: a
 * digest and schema-valid object do not establish Core provenance or release authority.
 */
export const sha256CoreReleaseVerificationAttestationV1 = (value: unknown): string =>
  sha256CanonicalJson(CoreReleaseVerificationAttestationSchema.parse(value) as unknown as JsonValue)

/**
 * Pure, non-authoritative manifest identity comparison. It proves only that strict manifest
 * identity and caller-supplied manifest bytes digest agree with the strict Core attestation.
 * Authenticated Core transport, runtime-nominal Core authority, and detached-signature key trust
 * remain mandatory at the consumer boundary.
 */
export const coreReleaseAttestationV1MatchesManifestIdentityShape = (
  attestationValue: unknown,
  manifestValue: unknown,
  manifestSha256Value: unknown
): boolean => {
  const attestation = CoreReleaseVerificationAttestationSchema.safeParse(attestationValue)
  const manifest = PluginManifestSchema.safeParse(manifestValue)
  const manifestSha256 = Sha256Schema.safeParse(manifestSha256Value)
  return (
    attestation.success &&
    manifest.success &&
    manifestSha256.success &&
    attestation.data.plugin_slug === manifest.data.plugin.slug &&
    attestation.data.plugin_version === manifest.data.plugin.version &&
    attestation.data.manifest_sha256 === manifestSha256.data
  )
}

export const StructurallyReleaseEligibleSchema = z
  .object({
    release_id: UuidSchema,
    plugin_id: UuidSchema,
    plugin_version_id: UuidSchema,
    plugin_slug: PluginSlugSchema,
    plugin_version: SemverSchema,
    manifest_sha256: Sha256Schema,
    content_tree_sha256: Sha256Schema,
    bundle_sha256: Sha256Schema,
    state: z.literal('released'),
    revoked_at: z.null(),
    verification_attestation: CoreReleaseVerificationAttestationSchema,
  })
  .strict()
  .superRefine((release, ctx) => {
    const attestation = release.verification_attestation
    const identityFields = [
      ['release_id', release.release_id, attestation.release_id],
      ['plugin_id', release.plugin_id, attestation.plugin_id],
      ['plugin_version_id', release.plugin_version_id, attestation.plugin_version_id],
      ['plugin_slug', release.plugin_slug, attestation.plugin_slug],
      ['plugin_version', release.plugin_version, attestation.plugin_version],
      ['manifest_sha256', release.manifest_sha256, attestation.manifest_sha256],
      ['content_tree_sha256', release.content_tree_sha256, attestation.content_tree_sha256],
      ['bundle_sha256', release.bundle_sha256, attestation.bundle_sha256],
    ] as const
    for (const [field, releaseValue, attestedValue] of identityFields) {
      if (releaseValue !== attestedValue) {
        ctx.addIssue({
          code: 'custom',
          message: 'PLUGIN_RELEASE_ATTESTATION_INVALID',
          path: ['verification_attestation', field],
        })
      }
    }
  })
  .readonly()

/**
 * Checks contract shape and release/attestation linkage only. It does not cryptographically verify
 * the publisher signature or authenticate Core provenance; callers need authenticated Core
 * transport and runtime-nominal Core authority before accepting the result.
 */
export const hasStructurallyValidReleaseEligibility = (value: unknown): boolean =>
  StructurallyReleaseEligibleSchema.safeParse(value).success
