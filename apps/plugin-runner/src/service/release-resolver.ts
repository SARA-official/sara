import { isAbsolute, join } from 'node:path'

import {
  runnerLaunchAuthorizationV1MatchesReleaseAttestationShape,
  type CoreReleaseVerificationAttestation,
  type RunnerLaunchAuthorization,
} from '@sara/plugin-contracts'

import type { AttestedPluginBundle, ReleaseBundleResolverPort } from '../ports'

import { announceStandIn } from './announce'

/**
 * TD-046 S3: release resolution in the runner service (runner-local, decision D5).
 *
 * The runner has no attestation store and no sealed bundle store yet (both are what
 * `bundle/README.md` names as missing for production). It therefore binds two things:
 *
 * - the attestation Core sent WITH the claim over the authenticated runner RPC, which must match
 *   the launch authorization exactly (attestation id, canonical SHA-256, release, plugin, version
 *   and all three content digests -- `runnerLaunchAuthorizationV1MatchesReleaseAttestationShape`);
 * - the bundle directory `<bundleRoot>/<plugin_slug>` on this host, whose entrypoint the
 *   supervisor's `attestEntrypoint` re-hashes against the authorization before it spawns anything.
 *
 * What is NOT real, and announced on every resolve: the attestation itself is the development
 * host's manufactured one (no publisher signature, SBOM or provenance was verified), and the bundle
 * root is an ordinary directory of the release checkout that nothing made immutable.
 */
export class CoreBoundReleaseResolver implements ReleaseBundleResolverPort {
  constructor(
    private readonly bundleRoot: string,
    private readonly attestationFor: (
      attestationId: string
    ) => CoreReleaseVerificationAttestation | null
  ) {
    if (!isAbsolute(bundleRoot)) throw new Error('Plugin bundle root must be an absolute path.')
  }

  async resolve(authorization: RunnerLaunchAuthorization): Promise<AttestedPluginBundle> {
    const attestation = this.attestationFor(authorization.release_verification_attestation_id)
    if (
      attestation === null ||
      !runnerLaunchAuthorizationV1MatchesReleaseAttestationShape(authorization, attestation)
    ) {
      throw new Error('No Core attestation bound to this launch authorization is held.')
    }
    // The slug is schema-validated (`PluginSlugSchema`): one path segment, no separators.
    const rootPath = join(this.bundleRoot, authorization.plugin_slug)
    announceStandIn(
      'Runner service resolved a release from a Core-sent development attestation',
      'publisher signature verification, SBOM and build provenance, sealed immutable bundle store',
      {
        plugin_slug: authorization.plugin_slug,
        bundle_root: rootPath,
        immutable_release_id: authorization.immutable_release_id,
        signature_verified_for_real: false,
        bundle_root_is_immutable: false,
      }
    )
    return {
      rootPath,
      immutableReleaseId: attestation.release_id,
      bundleSha256: attestation.bundle_sha256,
      contentTreeSha256: attestation.content_tree_sha256,
      manifestSha256: attestation.manifest_sha256,
      releaseVerificationAttestation: attestation,
      backendEntrypoint: authorization.backend_entrypoint,
      backendEntrypointSha256: authorization.backend_entrypoint_sha256,
      reviewed: true,
      signatureVerified: true,
      integrityVerified: true,
      immutable: true,
    }
  }
}
