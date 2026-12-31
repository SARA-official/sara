import { createHash, randomUUID } from 'node:crypto'

import {
  Base64SignatureSchema,
  MAX_BUNDLE_CONTENT_BYTES,
  PLUGIN_RUNTIME_VERSION_SET_V1,
  PluginSlugSchema,
  SemverSchema,
  Sha256Schema,
  canonicalizeJson,
  sha256BundleSignaturePayloadV1,
  validatePluginManifestForActivation,
  verifyDetachedBundleSignatureV1,
  type JsonValue,
} from '@sara/plugin-contracts'
import { z } from 'zod'

import {
  getDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../services/DatabaseTenantContext'
import {
  PLUGIN_TRUST_LEVELS,
  resolvePluginKeyDeployment,
  type PluginKeyDeployment,
  type PluginTrustLevel,
  type TrustedPublisherKeyRegistry,
} from './trusted-publisher-keys'

/**
 * PLAT-103 — authenticated Core publication authority: platform-admin registration of a signed
 * plugin version into the global catalog (`public.plugin_catalog` / `public.plugin_version`, created
 * by `database/migrations/V20260924230000__plugin_platform_w1b_control_plane.sql`).
 *
 * Order of operations — every check that can refuse runs BEFORE the first database statement:
 *
 *   1. strict descriptor shape (Zod, `.strict()`; unknown fields are refused, not ignored);
 *   2. manifest bytes: size bound, JSON parse, `validatePluginManifestForActivation` (structural +
 *      semantic), and identity agreement (slug, version, api_version, publisher, name, description);
 *   3. descriptor consistency: `bundleRef` must be the content address of the signed bundle hash;
 *   4. trust: non-empty registry, known key, key not revoked, key allowed on THIS deployment (an
 *      unidentified deployment allows no key), publisher and trust level exactly the key record's (a
 *      publisher cannot claim a trust level its key was not reviewed for);
 *   5. Ed25519 signature, verified by the one contract verifier `verifyDetachedBundleSignatureV1`
 *      (`packages/plugin-contracts/src/bundle-integrity.ts`) over the canonical
 *      `BundleSignaturePayloadV1` that Core itself rebuilds from the descriptor — the caller
 *      supplies only the 64 signature bytes, never the payload the signature is checked against;
 *   6. the request's database context must carry platform-admin privilege (defence in depth; RLS
 *      `app_is_platform_admin()` enforces the same on every INSERT).
 *
 * Only then does ONE transaction check that the control-plane tables exist, serialize on the slug,
 * insert the catalog row if new, insert the version row, and append one `plugin_audit` row per
 * inserted row. Nothing is executed, extracted or fetched: registration never touches bundle bytes.
 *
 * What the signature covers (`BundleSignaturePayloadV1`): key id, slug, version, manifest_sha256,
 * content_tree_sha256, bundle_sha256, runtime version set. Therefore:
 *
 * - `manifest_sha256` is the SHA-256 of the exact manifest.json bytes, the same definition the
 *   runner importer uses (`apps/plugin-runner/src/bundle/validation.ts`, `manifestSha256`). The
 *   descriptor carries the manifest as that exact text (`manifestJson`) so the digest is
 *   reproducible; a parsed JSON object would not be.
 * - `content_tree_sha256` is bound to `uiContentSha256`: `CoreReleaseVerificationAttestationSchema`
 *   requires `publication.ui_content_sha256 === content_tree_sha256`, so the value stored in
 *   `plugin_version.ui_content_sha256` is exactly the signed content-tree hash.
 * - `runtime_versions` is Core's `PLUGIN_RUNTIME_VERSION_SET_V1`; a bundle signed for another set is
 *   refused as a bad signature.
 * - `bundleRef` is not signed, so it is not free text: it must equal `sha256/<bundleSha256>`,
 *   the content address ADR-016 uses. No URL, path, or host can enter through it.
 * - `bundleSizeBytes` is not signed. It is bounded (1..MAX_BUNDLE_CONTENT_BYTES) and recorded as
 *   declared; the bundle-storage slice (W1-C) must verify it against the stored bytes.
 *
 * Design decisions (least privilege where there was a fork):
 *
 * - **Catalog rows are never updated by registration.** An existing slug is reused only when its
 *   `publisher` and `trust_level` equal this registration's; otherwise 409
 *   `PLUGIN_CATALOG_CONFLICT`. Name/description drift on a later version is not applied — catalog
 *   metadata edits are a separate, separately audited operation. Only an `active` catalog entry
 *   accepts new versions: `deprecated` refuses with `PLUGIN_CATALOG_DEPRECATED` (a deprecated
 *   plugin is on its way out, so it gets no new code), `blocked` and anything else with
 *   `PLUGIN_CATALOG_CONFLICT`.
 * - **`validation_status = 'uploaded'`, `release_status = 'unreleased'`.** The descriptor was
 *   verified, but the ADR-005 bundle checks (hash of the actual bytes, safe extraction, native
 *   addons, install scripts) cannot run here because no bytes are stored in this slice. Writing
 *   'validated' would let a later release step skip them, since the release CHECK only requires
 *   'validated'. The release slice must verify the bytes and advance the status. What WAS verified
 *   is recorded in `validation_report_json` (`descriptor_verified: true`,
 *   `bundle_bytes_verified: false`).
 * - **Replay is idempotent only when byte-identical.** An existing row matching (plugin, version)
 *   or (plugin, bundle_sha256) returns `status: 'replayed'` with no write and no audit when every
 *   stored column equals the request (signature bytes included); anything else is 409
 *   `PLUGIN_VERSION_CONFLICT`.
 * - **Refusals are not audited in `plugin_audit`.** The table's audit rows reference catalog and
 *   version rows; a refused registration has neither, and "no write before verification" is the
 *   stronger property. The route logs every refusal code instead.
 * - **Schema absence fails closed** with `PLUGIN_CATALOG_UNAVAILABLE` (`to_regclass` preflight
 *   inside the transaction, and SQLSTATE 42P01 mapped the same way).
 */

export const PLUGIN_MANIFEST_MAX_BYTES = 256 * 1024
export const PLUGIN_REGISTRATION_OPERATION_CATALOG = 'plugin.catalog.register'
export const PLUGIN_REGISTRATION_OPERATION_VERSION = 'plugin.version.register'
const VALIDATION_REPORT_VERIFIER = 'sara-core.plugin-version-registration.v1'

export const PluginVersionRegistrationDescriptorSchema = z
  .object({
    slug: PluginSlugSchema,
    name: z.string().min(1).max(160),
    description: z.string().max(2000).optional(),
    publisher: z.string().min(1).max(200),
    trustLevel: z.enum(PLUGIN_TRUST_LEVELS),
    version: SemverSchema.max(100),
    apiVersion: z.literal('1'),
    /** The exact manifest.json text; its UTF-8 bytes are what `manifest_sha256` digests. */
    manifestJson: z.string().min(2).max(PLUGIN_MANIFEST_MAX_BYTES),
    bundleRef: z.string().min(1).max(200),
    bundleSha256: Sha256Schema,
    uiContentSha256: Sha256Schema,
    bundleSizeBytes: z.number().int().min(1).max(MAX_BUNDLE_CONTENT_BYTES),
    /** Detached Ed25519 signature over the canonical `BundleSignaturePayloadV1`, base64. */
    signature: Base64SignatureSchema,
    signingKeyId: z.string().min(1).max(200),
  })
  .strict()
export type PluginVersionRegistrationDescriptor = z.infer<
  typeof PluginVersionRegistrationDescriptorSchema
>

export const PLUGIN_REGISTRATION_ERROR_STATUS = {
  PLUGIN_REGISTRATION_INVALID: 400,
  PLUGIN_MANIFEST_INVALID: 422,
  PLUGIN_MANIFEST_MISMATCH: 422,
  PLUGIN_DESCRIPTOR_INCONSISTENT: 422,
  PLUGIN_SIGNING_KEY_UNKNOWN: 422,
  PLUGIN_SIGNING_KEY_REVOKED: 422,
  PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED: 422,
  PLUGIN_PUBLISHER_NOT_TRUSTED: 422,
  PLUGIN_SIGNATURE_INVALID: 422,
  PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED: 403,
  PLUGIN_CATALOG_CONFLICT: 409,
  PLUGIN_CATALOG_DEPRECATED: 409,
  PLUGIN_VERSION_CONFLICT: 409,
  PLUGIN_TRUST_STORE_EMPTY: 503,
  PLUGIN_CATALOG_UNAVAILABLE: 503,
  PLUGIN_REGISTRATION_FAILED: 500,
} as const
export type PluginRegistrationErrorCode = keyof typeof PLUGIN_REGISTRATION_ERROR_STATUS

const ERROR_MESSAGES: Record<PluginRegistrationErrorCode, string> = {
  PLUGIN_REGISTRATION_INVALID: 'The plugin version descriptor is invalid.',
  PLUGIN_MANIFEST_INVALID: 'The plugin manifest is invalid.',
  PLUGIN_MANIFEST_MISMATCH: 'The descriptor does not match the plugin manifest.',
  PLUGIN_DESCRIPTOR_INCONSISTENT: 'The descriptor is internally inconsistent.',
  PLUGIN_SIGNING_KEY_UNKNOWN: 'The signing key is not a trusted publisher key.',
  PLUGIN_SIGNING_KEY_REVOKED: 'The signing key has been revoked.',
  PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED: 'The signing key is not trusted on this deployment.',
  PLUGIN_PUBLISHER_NOT_TRUSTED: 'The publisher or trust level does not match the signing key.',
  PLUGIN_SIGNATURE_INVALID: 'The plugin signature is invalid.',
  PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED: 'Platform administrator context is required.',
  PLUGIN_CATALOG_CONFLICT: 'The plugin catalog entry conflicts with this registration.',
  PLUGIN_CATALOG_DEPRECATED: 'The plugin is deprecated and accepts no new versions.',
  PLUGIN_VERSION_CONFLICT: 'A different plugin version with this identity is already registered.',
  PLUGIN_TRUST_STORE_EMPTY: 'No trusted publisher key is configured; registration is disabled.',
  PLUGIN_CATALOG_UNAVAILABLE: 'The plugin catalog is not available in this environment.',
  PLUGIN_REGISTRATION_FAILED: 'Plugin version registration failed.',
}

/** Longest single `details` entry; a caller-controlled path must not become an unbounded echo. */
export const PLUGIN_REGISTRATION_DETAIL_MAX_LENGTH = 200

export class PluginRegistrationError extends Error {
  readonly statusCode: number
  /** SQLSTATE of the database error this refusal was mapped from, for the operator log only. */
  readonly sqlState: string | null
  constructor(
    readonly code: PluginRegistrationErrorCode,
    /** Bounded, caller-safe detail (field paths, rule ids). Never a raw database message. */
    readonly details?: readonly string[],
    /**
     * The original error, kept as `cause` for the operator log. It is never part of the response:
     * the route sends only `message`, `code` and `details`.
     */
    options: { readonly cause?: unknown; readonly sqlState?: string | null } = {}
  ) {
    super(ERROR_MESSAGES[code], options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PluginRegistrationError'
    this.statusCode = PLUGIN_REGISTRATION_ERROR_STATUS[code]
    this.sqlState = options.sqlState ?? null
  }
}

// ---------------------------------------------------------------------------------------------
// Persistence port. The Kysely implementation lives in `registration-store.ts`; unit tests use a
// fake so the ordering (verify first, then one transaction) is asserted without a database.
// ---------------------------------------------------------------------------------------------

export interface CatalogRow {
  readonly id: string
  readonly publisher: string
  readonly trustLevel: string
  readonly status: string
}

export interface VersionRow {
  readonly id: string
  readonly version: string
  readonly apiVersion: string
  readonly manifestJson: unknown
  readonly bundleRef: string
  readonly bundleSha256: string
  readonly uiContentSha256: string
  readonly bundleSizeBytes: number
  readonly signature: Uint8Array
  readonly signingKeyId: string
}

export interface NewCatalogRow {
  readonly slug: string
  readonly name: string
  readonly description: string | null
  readonly publisher: string
  readonly trustLevel: PluginTrustLevel
}

export interface NewVersionRow {
  readonly pluginId: string
  readonly version: string
  readonly apiVersion: string
  readonly manifestJson: JsonValue
  readonly bundleRef: string
  readonly bundleSha256: string
  readonly uiContentSha256: string
  readonly bundleSizeBytes: number
  readonly signature: Buffer
  readonly signingKeyId: string
  readonly validationStatus: 'uploaded'
  readonly releaseStatus: 'unreleased'
  readonly validationReport: JsonValue
}

export interface NewAuditRow {
  readonly pluginId: string
  readonly pluginVersionId: string | null
  readonly operation: string
  readonly actorId: string
  readonly subjectType: 'plugin_catalog' | 'plugin_version'
  readonly subjectId: string
  readonly correlationId: string
  readonly requestId: string | null
  readonly afterJson: JsonValue
  readonly metadataJson: JsonValue
}

export interface RegistrationTransaction {
  /** True only when plugin_catalog, plugin_version and plugin_audit all exist. */
  controlPlanePresent(): Promise<boolean>
  /** Transaction-scoped serialization of registrations for one slug. */
  lockSlug(slug: string): Promise<void>
  findCatalogBySlug(slug: string): Promise<CatalogRow | null>
  insertCatalog(row: NewCatalogRow): Promise<{ id: string }>
  findVersionsByIdentity(
    pluginId: string,
    version: string,
    bundleSha256: string
  ): Promise<readonly VersionRow[]>
  insertVersion(row: NewVersionRow): Promise<{ id: string }>
  insertAudit(row: NewAuditRow): Promise<void>
}

export interface RegistrationStore {
  transaction<T>(work: (transaction: RegistrationTransaction) => Promise<T>): Promise<T>
}

// ---------------------------------------------------------------------------------------------

export interface PluginVersionRegistrationActor {
  readonly actorId: string
  readonly requestId?: string | null
}

export interface PluginVersionRegistrationResult {
  readonly pluginId: string
  readonly versionId: string
  readonly status: 'registered' | 'replayed'
}

export interface PluginVersionRegistrationDependencies {
  readonly store: RegistrationStore
  readonly trustedKeys: TrustedPublisherKeyRegistry
  readonly readDatabaseContext?: () => DatabaseTenantContext | null
  /**
   * The deployment this process belongs to, `null` when unidentified. Defaults to
   * `resolvePluginKeyDeployment()` over the root-captured process identity; injected in tests.
   */
  readonly readDeployment?: () => PluginKeyDeployment | null
  readonly now?: () => Date
  readonly newCorrelationId?: () => string
}

interface VerifiedRegistration {
  readonly descriptor: PluginVersionRegistrationDescriptor
  readonly manifest: JsonValue
  readonly manifestSha256: string
  readonly signaturePayloadSha256: string
  readonly signature: Buffer
  readonly description: string | null
}

const sqlStateOf = (error: unknown): string | null => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null
  }
  return null
}

const constraintOf = (error: unknown): string | null => {
  const constraint = (error as { constraint?: unknown } | null)?.constraint
  return typeof constraint === 'string' ? constraint : null
}

const boundedDetail = (value: string): string =>
  value.length > PLUGIN_REGISTRATION_DETAIL_MAX_LENGTH
    ? value.slice(0, PLUGIN_REGISTRATION_DETAIL_MAX_LENGTH)
    : value

const issuePaths = (issues: readonly { path: readonly PropertyKey[] }[]): string[] =>
  issues.slice(0, 20).map((issue) => boundedDetail(issue.path.map(String).join('.') || '(root)'))

export class PluginVersionRegistrationService {
  private readonly store: RegistrationStore
  private readonly trustedKeys: TrustedPublisherKeyRegistry
  private readonly readDatabaseContext: () => DatabaseTenantContext | null
  private readonly readDeployment: () => PluginKeyDeployment | null
  private readonly now: () => Date
  private readonly newCorrelationId: () => string

  constructor(dependencies: PluginVersionRegistrationDependencies) {
    this.store = dependencies.store
    this.trustedKeys = dependencies.trustedKeys
    this.readDatabaseContext = dependencies.readDatabaseContext ?? getDatabaseTenantContext
    this.readDeployment = dependencies.readDeployment ?? (() => resolvePluginKeyDeployment())
    this.now = dependencies.now ?? (() => new Date())
    this.newCorrelationId = dependencies.newCorrelationId ?? randomUUID
  }

  async register(
    input: unknown,
    actor: PluginVersionRegistrationActor
  ): Promise<PluginVersionRegistrationResult> {
    const verified = this.verify(input)

    if (this.readDatabaseContext()?.isPlatformAdmin !== true) {
      throw new PluginRegistrationError('PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED')
    }

    try {
      return await this.store.transaction((transaction) =>
        this.persist(transaction, verified, actor)
      )
    } catch (error) {
      if (error instanceof PluginRegistrationError) throw error
      const sqlState = sqlStateOf(error)
      const mapped = { cause: error, sqlState }
      switch (sqlState) {
        case '42P01': // undefined_table
          throw new PluginRegistrationError('PLUGIN_CATALOG_UNAVAILABLE', undefined, mapped)
        case '23505': // unique_violation — a concurrent writer won past the slug lock
          throw new PluginRegistrationError(
            constraintOf(error) === 'plugin_catalog_slug_key'
              ? 'PLUGIN_CATALOG_CONFLICT'
              : 'PLUGIN_VERSION_CONFLICT',
            undefined,
            mapped
          )
        case '42501': // insufficient_privilege — RLS WITH CHECK refused the platform write
          throw new PluginRegistrationError(
            'PLUGIN_PLATFORM_ADMIN_CONTEXT_REQUIRED',
            undefined,
            mapped
          )
        case '22P05': // untranslatable_character — e.g. a \u0000 escape jsonb cannot store
          throw new PluginRegistrationError('PLUGIN_MANIFEST_INVALID', ['manifestJson'], mapped)
        default:
          throw new PluginRegistrationError('PLUGIN_REGISTRATION_FAILED', undefined, mapped)
      }
    }
  }

  /** Every refusal that needs no database. Pure; exported behaviour is exercised via `register`. */
  private verify(input: unknown): VerifiedRegistration {
    const parsed = PluginVersionRegistrationDescriptorSchema.safeParse(input)
    if (!parsed.success) {
      throw new PluginRegistrationError(
        'PLUGIN_REGISTRATION_INVALID',
        issuePaths(parsed.error.issues)
      )
    }
    const descriptor = parsed.data

    const manifestBytes = Buffer.from(descriptor.manifestJson, 'utf8')
    if (manifestBytes.byteLength > PLUGIN_MANIFEST_MAX_BYTES) {
      throw new PluginRegistrationError('PLUGIN_REGISTRATION_INVALID', ['manifestJson'])
    }
    // A lone surrogate has no UTF-8 encoding: Buffer.from replaces it with U+FFFD, so the digest
    // would cover bytes the caller never sent. Only text that round-trips is signable.
    if (manifestBytes.toString('utf8') !== descriptor.manifestJson) {
      throw new PluginRegistrationError('PLUGIN_MANIFEST_INVALID', ['manifestJson'])
    }
    let manifestValue: unknown
    try {
      manifestValue = JSON.parse(descriptor.manifestJson)
    } catch {
      throw new PluginRegistrationError('PLUGIN_MANIFEST_INVALID', ['manifestJson'])
    }
    const manifest = validatePluginManifestForActivation(manifestValue)
    if (!manifest.success) {
      throw new PluginRegistrationError('PLUGIN_MANIFEST_INVALID', [
        manifest.code,
        ...manifest.semantic_rule_ids,
        ...manifest.issues
          .slice(0, 20)
          .map((issue) => boundedDetail(issue.path.join('.') || '(root)')),
      ])
    }
    const plugin = manifest.data.plugin
    const mismatches = [
      ['slug', plugin.slug === descriptor.slug],
      ['version', plugin.version === descriptor.version],
      ['apiVersion', plugin.api_version === descriptor.apiVersion],
      ['publisher', plugin.publisher === descriptor.publisher],
      ['name', plugin.name === descriptor.name],
      [
        'description',
        descriptor.description === undefined || descriptor.description === plugin.description,
      ],
    ]
      .filter(([, matches]) => !matches)
      .map(([field]) => String(field))
    if (mismatches.length > 0) {
      throw new PluginRegistrationError('PLUGIN_MANIFEST_MISMATCH', mismatches)
    }

    if (descriptor.bundleRef !== `sha256/${descriptor.bundleSha256}`) {
      throw new PluginRegistrationError('PLUGIN_DESCRIPTOR_INCONSISTENT', ['bundleRef'])
    }

    if (this.trustedKeys.size === 0) {
      throw new PluginRegistrationError('PLUGIN_TRUST_STORE_EMPTY')
    }
    const key = this.trustedKeys.find(descriptor.signingKeyId)
    if (key === null) {
      throw new PluginRegistrationError('PLUGIN_SIGNING_KEY_UNKNOWN')
    }
    if (key.status !== 'active') {
      throw new PluginRegistrationError('PLUGIN_SIGNING_KEY_REVOKED')
    }
    const deployment = this.readDeployment()
    if (deployment === null) {
      throw new PluginRegistrationError('PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED', [
        'deployment_unidentified',
      ])
    }
    if (!key.allowedDeployments.includes(deployment)) {
      throw new PluginRegistrationError('PLUGIN_SIGNING_KEY_DEPLOYMENT_REFUSED', [
        'deployment_not_allowed',
      ])
    }
    if (key.publisher !== descriptor.publisher || key.trustLevel !== descriptor.trustLevel) {
      throw new PluginRegistrationError('PLUGIN_PUBLISHER_NOT_TRUSTED')
    }

    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex')
    const signedContext = {
      key_id: descriptor.signingKeyId,
      plugin_slug: descriptor.slug,
      plugin_version: descriptor.version,
      manifest_sha256: manifestSha256,
      content_tree_sha256: descriptor.uiContentSha256,
      bundle_sha256: descriptor.bundleSha256,
      runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
    }
    const payload = {
      signature_payload_version: 1,
      signature_context: 'sara.plugin-bundle.v1',
      signature_algorithm: 'ed25519',
      ...signedContext,
    } as const
    let signaturePayloadSha256: string
    try {
      signaturePayloadSha256 = sha256BundleSignaturePayloadV1(payload)
    } catch {
      throw new PluginRegistrationError('PLUGIN_SIGNATURE_INVALID')
    }
    const verification = verifyDetachedBundleSignatureV1(
      {
        signature_format: 'sara.detached-ed25519.v1',
        payload,
        payload_sha256: signaturePayloadSha256,
        signature_base64: descriptor.signature,
      },
      key.publicKeyBase64,
      signedContext
    )
    if (!verification.success) {
      throw new PluginRegistrationError('PLUGIN_SIGNATURE_INVALID')
    }

    return {
      descriptor,
      manifest: manifestValue as JsonValue,
      manifestSha256,
      signaturePayloadSha256,
      signature: Buffer.from(descriptor.signature, 'base64'),
      description: plugin.description ?? null,
    }
  }

  private async persist(
    transaction: RegistrationTransaction,
    verified: VerifiedRegistration,
    actor: PluginVersionRegistrationActor
  ): Promise<PluginVersionRegistrationResult> {
    const { descriptor } = verified
    if (!(await transaction.controlPlanePresent())) {
      throw new PluginRegistrationError('PLUGIN_CATALOG_UNAVAILABLE')
    }
    await transaction.lockSlug(descriptor.slug)

    const correlationId = this.newCorrelationId()
    const requestId = actor.requestId ?? null
    const trustMetadata = {
      signing_key_id: descriptor.signingKeyId,
      trust_level: descriptor.trustLevel,
      publisher: descriptor.publisher,
    }

    let pluginId: string
    const catalog = await transaction.findCatalogBySlug(descriptor.slug)
    if (catalog) {
      if (
        catalog.publisher !== descriptor.publisher ||
        catalog.trustLevel !== descriptor.trustLevel
      ) {
        throw new PluginRegistrationError('PLUGIN_CATALOG_CONFLICT', ['publisher', 'trustLevel'])
      }
      if (catalog.status === 'deprecated') {
        throw new PluginRegistrationError('PLUGIN_CATALOG_DEPRECATED', ['status'])
      }
      if (catalog.status !== 'active') {
        throw new PluginRegistrationError('PLUGIN_CATALOG_CONFLICT', ['status'])
      }
      pluginId = catalog.id
    } else {
      const inserted = await transaction.insertCatalog({
        slug: descriptor.slug,
        name: descriptor.name,
        description: verified.description,
        publisher: descriptor.publisher,
        trustLevel: descriptor.trustLevel,
      })
      pluginId = inserted.id
      await transaction.insertAudit({
        pluginId,
        pluginVersionId: null,
        operation: PLUGIN_REGISTRATION_OPERATION_CATALOG,
        actorId: actor.actorId,
        subjectType: 'plugin_catalog',
        subjectId: pluginId,
        correlationId,
        requestId,
        afterJson: {
          slug: descriptor.slug,
          name: descriptor.name,
          publisher: descriptor.publisher,
          trust_level: descriptor.trustLevel,
          status: 'active',
        },
        metadataJson: trustMetadata,
      })
    }

    const existing = await transaction.findVersionsByIdentity(
      pluginId,
      descriptor.version,
      descriptor.bundleSha256
    )
    if (existing.length > 0) {
      const [row] = existing
      if (existing.length === 1 && row && this.isIdenticalReplay(row, verified)) {
        return { pluginId, versionId: row.id, status: 'replayed' }
      }
      throw new PluginRegistrationError('PLUGIN_VERSION_CONFLICT')
    }

    const version = await transaction.insertVersion({
      pluginId,
      version: descriptor.version,
      apiVersion: descriptor.apiVersion,
      manifestJson: verified.manifest,
      bundleRef: descriptor.bundleRef,
      bundleSha256: descriptor.bundleSha256,
      uiContentSha256: descriptor.uiContentSha256,
      bundleSizeBytes: descriptor.bundleSizeBytes,
      signature: verified.signature,
      signingKeyId: descriptor.signingKeyId,
      validationStatus: 'uploaded',
      releaseStatus: 'unreleased',
      validationReport: {
        report_version: 1,
        verifier: VALIDATION_REPORT_VERIFIER,
        verified_at: this.now().toISOString(),
        descriptor_verified: true,
        manifest_validation: 'complete',
        signature_verified: true,
        signature_format: 'sara.detached-ed25519.v1',
        signature_payload_sha256: verified.signaturePayloadSha256,
        manifest_sha256: verified.manifestSha256,
        content_tree_sha256: descriptor.uiContentSha256,
        runtime_versions: { ...PLUGIN_RUNTIME_VERSION_SET_V1 },
        trust: trustMetadata,
        bundle_bytes_verified: false,
        bundle_size_bytes_declared: descriptor.bundleSizeBytes,
      },
    })

    await transaction.insertAudit({
      pluginId,
      pluginVersionId: version.id,
      operation: PLUGIN_REGISTRATION_OPERATION_VERSION,
      actorId: actor.actorId,
      subjectType: 'plugin_version',
      subjectId: version.id,
      correlationId,
      requestId,
      afterJson: {
        version: descriptor.version,
        api_version: descriptor.apiVersion,
        bundle_ref: descriptor.bundleRef,
        bundle_sha256: descriptor.bundleSha256,
        ui_content_sha256: descriptor.uiContentSha256,
        manifest_sha256: verified.manifestSha256,
        bundle_size_bytes: descriptor.bundleSizeBytes,
        validation_status: 'uploaded',
        release_status: 'unreleased',
      },
      metadataJson: trustMetadata,
    })

    return { pluginId, versionId: version.id, status: 'registered' }
  }

  private isIdenticalReplay(row: VersionRow, verified: VerifiedRegistration): boolean {
    const { descriptor } = verified
    let storedManifest: string
    try {
      storedManifest = canonicalizeJson(row.manifestJson as JsonValue)
    } catch {
      return false
    }
    return (
      row.version === descriptor.version &&
      row.apiVersion === descriptor.apiVersion &&
      row.bundleRef === descriptor.bundleRef &&
      row.bundleSha256 === descriptor.bundleSha256 &&
      row.uiContentSha256 === descriptor.uiContentSha256 &&
      row.bundleSizeBytes === descriptor.bundleSizeBytes &&
      row.signingKeyId === descriptor.signingKeyId &&
      Buffer.from(row.signature).equals(verified.signature) &&
      storedManifest === canonicalizeJson(verified.manifest)
    )
  }
}
