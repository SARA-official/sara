import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  CoreReleaseVerificationAttestationSchema,
  PLUGIN_RUNTIME_VERSION_SET_V1,
  sha256BundleSignaturePayloadV1,
  sha256CoreReleaseVerificationAttestationV1,
  type CoreReleaseVerificationAttestation,
} from '@sara/plugin-contracts'

import type { AttestedPluginBundle, ReleaseBundleResolverPort } from './runner-ports'
import { announceStandIn } from './stub-announcement'

/**
 * The stable identities under which this host runs a development plugin.
 *
 * One set per plugin: two plugins that shared an installation, release or plugin id would be
 * indistinguishable to every record the runner asserts against, and `assertClaimIntegrity` would
 * pass on a claim naming the wrong bundle. The values are literals because nothing here issues
 * identifiers — a real installation id comes from Core's installation table (PLAT-101), which does
 * not exist yet.
 */
export interface DevelopmentReleaseIds {
  readonly tenant: string
  readonly installation: string
  readonly plugin: string
  readonly pluginVersion: string
  readonly release: string
  readonly authorization: string
  readonly attestation: string
  readonly issuerInstance: string
  readonly publication: string
  readonly permissionSnapshot: string
}

/** The runner identity is a property of this host, not of any plugin it runs. */
export const DEVELOPMENT_RUNNER_ID = '00000000-0000-4000-8000-00000000d011'

/**
 * A plugin this host knows how to run.
 *
 * Everything that used to be a module-level constant naming the probe lives here instead, so the
 * host's path is generic in the plugin rather than in name only: a second plugin is a second value
 * of this type, not a second code path (DEV-401).
 */
export interface DevelopmentPluginIdentity {
  readonly slug: string
  readonly version: string
  readonly handlerKey: string
  /** Bundle-relative path to the built entrypoint the plugin's own build step produces. */
  readonly bundleEntrypoint: string
  readonly ids: DevelopmentReleaseIds
}

export const MVP_LIGHT_PROBE_PLUGIN: DevelopmentPluginIdentity = {
  slug: 'mvp-light-probe',
  version: '0.2.0',
  handlerKey: 'probe.run',
  bundleEntrypoint: 'backend/index.generated.mjs',
  ids: {
    tenant: '00000000-0000-4000-8000-00000000d001',
    installation: '00000000-0000-4000-8000-00000000d002',
    plugin: '00000000-0000-4000-8000-00000000d003',
    pluginVersion: '00000000-0000-4000-8000-00000000d004',
    release: '00000000-0000-4000-8000-00000000d005',
    authorization: '00000000-0000-4000-8000-00000000d006',
    attestation: '00000000-0000-4000-8000-00000000d007',
    issuerInstance: '00000000-0000-4000-8000-00000000d008',
    publication: '00000000-0000-4000-8000-00000000d009',
    permissionSnapshot: '00000000-0000-4000-8000-00000000d010',
  },
}

export const DEV_CONTROL_PLUGIN: DevelopmentPluginIdentity = {
  slug: 'dev-control',
  version: '0.7.0',
  handlerKey: 'projector.status',
  bundleEntrypoint: 'backend/index.generated.mjs',
  ids: {
    tenant: '00000000-0000-4000-8000-00000000d001',
    installation: '00000000-0000-4000-8000-00000000d102',
    plugin: '00000000-0000-4000-8000-00000000d103',
    pluginVersion: '00000000-0000-4000-8000-00000000d104',
    release: '00000000-0000-4000-8000-00000000d105',
    authorization: '00000000-0000-4000-8000-00000000d106',
    attestation: '00000000-0000-4000-8000-00000000d107',
    issuerInstance: '00000000-0000-4000-8000-00000000d108',
    publication: '00000000-0000-4000-8000-00000000d109',
    permissionSnapshot: '00000000-0000-4000-8000-00000000d110',
  },
}

/** Every plugin this host can run. The tenant is shared; nothing else is. */
export const DEVELOPMENT_PLUGINS: readonly DevelopmentPluginIdentity[] = [
  MVP_LIGHT_PROBE_PLUGIN,
  DEV_CONTROL_PLUGIN,
]

/**
 * Resolves the checkout or immutable-release root from Core's supported module layouts.
 *
 * Vitest loads this module from its TypeScript source directory. The production Core build is a
 * set of flattened CommonJS bundles: `apps/core/dist/index.js` (API) and
 * `apps/core/dist/workers/cli.js` (worker), so `__dirname` is `apps/core/dist` or one directory
 * below it. Rejecting any other shape keeps a bundler-layout change from silently reading plugin
 * code outside the release.
 */
export const resolveDevelopmentPluginRepositoryRoot = (moduleDirectory: string): string => {
  const normalizedModuleDirectory = resolve(moduleDirectory)
  const bundledRoot = resolve(normalizedModuleDirectory, '../../..')
  if (normalizedModuleDirectory === join(bundledRoot, 'apps', 'core', 'dist')) {
    return bundledRoot
  }

  const bundledEntryRoot = resolve(normalizedModuleDirectory, '../../../..')
  if (resolve(normalizedModuleDirectory, '..') === join(bundledEntryRoot, 'apps', 'core', 'dist')) {
    return bundledEntryRoot
  }

  const sourceRoot = resolve(normalizedModuleDirectory, '../../../../..')
  if (
    normalizedModuleDirectory === join(sourceRoot, 'apps', 'core', 'src', 'plugins', 'runner-host')
  ) {
    return sourceRoot
  }

  throw new Error(
    `Cannot resolve plugin repository root from unsupported Core module layout: ${moduleDirectory}`
  )
}

/**
 * Resolved on first use, never at import: this module is reachable from the worker bundle (through
 * the PLG-L04 email hook), and an import-time throw there takes the whole worker down. A layout
 * this cannot resolve fails only the plugin load that needed it.
 */
let repositoryRoot: string | null = null
const developmentPluginRepositoryRoot = (): string =>
  (repositoryRoot ??= resolveDevelopmentPluginRepositoryRoot(__dirname))
const bundleRootOf = (identity: DevelopmentPluginIdentity): string =>
  join(developmentPluginRepositoryRoot(), 'plugins', identity.slug)
const buildCommandOf = (identity: DevelopmentPluginIdentity): string =>
  `pnpm -C plugins/${identity.slug} build`

export interface DevelopmentPluginRelease {
  readonly identity: DevelopmentPluginIdentity
  readonly bundleRoot: string
  readonly backendEntrypoint: string
  readonly backendEntrypointSha256: string
  readonly bundleSha256: string
  readonly contentTreeSha256: string
  readonly manifestSha256: string
  readonly attestation: CoreReleaseVerificationAttestation
  readonly attestationSha256: string
}

const sha256File = async (path: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

/**
 * Builds the release attestation the runner will verify the launch authorization against.
 *
 * **Everything about it except the entrypoint digest is manufactured by the host that consumes
 * it.** A real attestation is produced by Core's release-verification pipeline after it has checked
 * a publisher's detached signature against a trust store, verified the SBOM and build provenance,
 * and published the bundle immutably. Here the signature is a constant, the trust store does not
 * exist, and `bundle_sha256`, `content_tree_sha256` and `manifest_sha256` are all the digest of the
 * single built file, because there is no bundle format, no content tree, and no manifest.
 *
 * What still holds: the entrypoint digest is real, and `attestEntrypoint` re-hashes the file on
 * disk before spawning it, so the child that runs is provably the file this attestation describes.
 * The chain of custody *above* that digest is fiction, which is why every resolve announces itself.
 */
const buildAttestation = (
  identity: DevelopmentPluginIdentity,
  digest: string
): CoreReleaseVerificationAttestation => {
  const signaturePayload = {
    signature_payload_version: 1,
    signature_context: 'sara.plugin-bundle.v1',
    signature_algorithm: 'ed25519',
    key_id: 'sara-development-unsigned',
    plugin_slug: identity.slug,
    plugin_version: identity.version,
    manifest_sha256: digest,
    content_tree_sha256: digest,
    bundle_sha256: digest,
    runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
  } as const
  return CoreReleaseVerificationAttestationSchema.parse({
    attestation_version: 1,
    attestation_type: 'sara.core.release-verification',
    attestation_id: identity.ids.attestation,
    issuer: 'sara-core',
    issuer_instance_id: identity.ids.issuerInstance,
    release_id: identity.ids.release,
    plugin_id: identity.ids.plugin,
    plugin_version_id: identity.ids.pluginVersion,
    plugin_slug: identity.slug,
    plugin_version: identity.version,
    bundle_sha256: digest,
    content_tree_sha256: digest,
    manifest_sha256: digest,
    sbom_sha256: digest,
    build_report_sha256: digest,
    detached_bundle_signature: {
      signature_format: 'sara.detached-ed25519.v1',
      payload: signaturePayload,
      payload_sha256: sha256BundleSignaturePayloadV1(signaturePayload),
      signature_base64: Buffer.alloc(64, 0).toString('base64'),
    },
    publisher_signature_signed_at: '2026-08-17T00:00:00.000Z',
    verification: {
      outcome: 'verified',
      verified_at: '2026-08-17T00:00:00.000Z',
      bundle_integrity_verified: true,
      signature_verified: true,
      sbom_verified: true,
      build_provenance_verified: true,
      trust_store: {
        store_id: 'sara-development-unsigned',
        revision: '0',
        root_sha256: digest,
        key_record_sha256: digest,
      },
    },
    publication: {
      ui_content_root: `sha256/${digest}`,
      ui_content_sha256: digest,
      immutable: true,
      atomic: true,
      in_place_mutation: false,
      publication_id: identity.ids.publication,
      publisher_instance_id: identity.ids.issuerInstance,
      published_at: '2026-08-17T00:00:00.000Z',
      atomic_switch_sha256: digest,
    },
    produced_at: '2026-08-17T00:00:00.000Z',
  })
}

/**
 * The client-safe failure for a bundle this host cannot find. `error.message` here is intentionally
 * verbose — it names the missing entrypoint's absolute path and the command that builds it, because
 * this is what a developer sees when a test or a local run throws it. It must never reach an HTTP
 * response: `routes/plugins-runner-host.ts` catches this type specifically and answers with a
 * bounded `PLUGIN_BUNDLE_UNAVAILABLE` code instead, logging this message server-side only.
 */
export class PluginBundleNotBuiltError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PluginBundleNotBuiltError'
  }
}

/**
 * Reads the plugin bundle the plugin package built for itself. Core never compiles a plugin, and
 * this function does not either: a published release is an already-built artifact, and a request
 * must not have the side effect, or the resource cost, of spawning a package build. A missing
 * bundle — including on Demo, whose `tsx watch` Core has no build phase of its own — fails closed
 * with `PluginBundleNotBuiltError`, whose message names the command that produces it. That message
 * is for the server log only — see `PluginBundleNotBuiltError`'s doc comment. The approved plan
 * (D2) is to invoke a plugin from its signed bundle store rather than its source tree; until that
 * lands, the fix for a missing bundle is to run the plugin's own build step out of band, not to
 * have this host build it on request.
 */
export const loadDevelopmentPluginRelease = async (
  identity: DevelopmentPluginIdentity
): Promise<DevelopmentPluginRelease> => {
  const bundleRoot = bundleRootOf(identity)
  const entrypointPath = join(bundleRoot, identity.bundleEntrypoint)
  const found = await stat(entrypointPath).catch(() => null)
  if (found === null || !found.isFile()) {
    throw new PluginBundleNotBuiltError(
      `Plugin bundle is not built: ${entrypointPath} does not exist. ` +
        `Run \`${buildCommandOf(identity)}\` first.`
    )
  }
  const digest = await sha256File(entrypointPath)
  const attestation = buildAttestation(identity, digest)
  return {
    identity,
    bundleRoot,
    backendEntrypoint: identity.bundleEntrypoint,
    backendEntrypointSha256: digest,
    bundleSha256: digest,
    contentTreeSha256: digest,
    manifestSha256: digest,
    attestation,
    attestationSha256: sha256CoreReleaseVerificationAttestationV1(attestation),
  }
}

/**
 * Resolves the launch authorization to the bundle above. A production resolver reads an immutable
 * release directory that Core's publication step wrote and re-verifies it; this one asserts the
 * four literal attestations (`reviewed`, `signatureVerified`, `integrityVerified`, `immutable`) on
 * a directory inside the working tree that nothing made immutable.
 */
export class DevelopmentReleaseBundleResolver implements ReleaseBundleResolverPort {
  constructor(private readonly release: DevelopmentPluginRelease) {}

  async resolve(): Promise<AttestedPluginBundle> {
    announceStandIn(
      'DevelopmentReleaseBundleResolver asserted a manufactured release attestation',
      'publisher signature verification, SBOM and build provenance, immutable publication',
      {
        plugin_slug: this.release.identity.slug,
        bundle_root: this.release.bundleRoot,
        backend_entrypoint: this.release.backendEntrypoint,
        backend_entrypoint_sha256: this.release.backendEntrypointSha256,
        signature_verified_for_real: false,
        bundle_root_is_immutable: false,
      }
    )
    return {
      rootPath: this.release.bundleRoot,
      immutableReleaseId: this.release.identity.ids.release,
      bundleSha256: this.release.bundleSha256,
      contentTreeSha256: this.release.contentTreeSha256,
      manifestSha256: this.release.manifestSha256,
      releaseVerificationAttestation: this.release.attestation,
      backendEntrypoint: this.release.backendEntrypoint,
      backendEntrypointSha256: this.release.backendEntrypointSha256,
      reviewed: true,
      signatureVerified: true,
      integrityVerified: true,
      immutable: true,
    }
  }
}

/**
 * D2: the release of an INSTALLED plugin, read from its bundle-store directory
 * (`<store>/sha256/<bundleSha256>`, `resolveBundleStoreRoot`) instead of the source tree. A stored
 * release is an already-built artifact: nothing is ever built here, and a missing entrypoint fails
 * with `PluginBundleNotBuiltError` (whose message is for the server log only).
 *
 * The attestation is still manufactured by `buildAttestation` (the same stand-in as above): the
 * caller has verified the manifest bytes against the digest registration recorded, and the runner
 * re-hashes this entrypoint before spawning it; the chain of custody between those two is not a
 * real release-verification attestation yet.
 */
export const loadStoredPluginRelease = async (
  identity: DevelopmentPluginIdentity,
  bundleRoot: string
): Promise<DevelopmentPluginRelease> => {
  const entrypointPath = join(bundleRoot, identity.bundleEntrypoint)
  const found = await stat(entrypointPath).catch(() => null)
  if (found === null || !found.isFile()) {
    throw new PluginBundleNotBuiltError(
      `Stored plugin bundle has no backend entrypoint: ${entrypointPath} does not exist.`
    )
  }
  const digest = await sha256File(entrypointPath)
  const attestation = buildAttestation(identity, digest)
  return {
    identity,
    bundleRoot,
    backendEntrypoint: identity.bundleEntrypoint,
    backendEntrypointSha256: digest,
    bundleSha256: digest,
    contentTreeSha256: digest,
    manifestSha256: digest,
    attestation,
    attestationSha256: sha256CoreReleaseVerificationAttestationV1(attestation),
  }
}
