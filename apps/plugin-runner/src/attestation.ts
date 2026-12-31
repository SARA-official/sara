import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import {
  RunnerLaunchAuthorizationSchema,
  isSafeBundleRelativePath,
  runnerLaunchAuthorizationV1MatchesReleaseAttestationShape,
  type RunnerLaunchAuthorization,
} from '@sara/plugin-contracts'

import { RunnerFault } from './fault'
import type { ClockPort, ReleaseBundleResolverPort } from './ports'

interface AttestedEntrypoint {
  readonly authorization: RunnerLaunchAuthorization
  readonly bundleRoot: string
  readonly entrypointPath: string
}

const hashFile = async (path: string): Promise<string> => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const isContainedPath = (root: string, candidate: string): boolean => {
  const fromRoot = relative(root, candidate)
  return fromRoot.length > 0 && !fromRoot.startsWith('..') && !isAbsolute(fromRoot)
}

const rejectAttestation = (message: string): never => {
  throw new RunnerFault('PLUGIN_RELEASE_ATTESTATION_INVALID', message, false)
}

export const assertAuthorizationCurrent = (
  authorization: RunnerLaunchAuthorization,
  clock: ClockPort
): void => {
  const now = clock.now().getTime()
  if (Date.parse(authorization.issued_at) > now || Date.parse(authorization.expires_at) <= now) {
    rejectAttestation('Launch authorization is not currently valid.')
  }
}

export const attestEntrypoint = async (
  rawAuthorization: RunnerLaunchAuthorization,
  resolver: ReleaseBundleResolverPort,
  clock: ClockPort
): Promise<AttestedEntrypoint> => {
  if (!isSafeBundleRelativePath(rawAuthorization.backend_entrypoint)) {
    throw new RunnerFault('PLUGIN_UNSAFE_BUNDLE_PATH', 'Backend entrypoint is unsafe', false)
  }
  const parsed = RunnerLaunchAuthorizationSchema.safeParse(rawAuthorization)
  if (!parsed.success || parsed.data === undefined) {
    return rejectAttestation('Launch authorization does not satisfy the public contract.')
  }
  const authorization: RunnerLaunchAuthorization = parsed.data
  assertAuthorizationCurrent(authorization, clock)
  const bundle = await resolver.resolve(authorization)
  const matchesAuthorization =
    bundle.reviewed === true &&
    bundle.signatureVerified === true &&
    bundle.integrityVerified === true &&
    bundle.immutable === true &&
    bundle.immutableReleaseId === authorization.immutable_release_id &&
    bundle.bundleSha256 === authorization.bundle_sha256 &&
    bundle.contentTreeSha256 === authorization.content_tree_sha256 &&
    bundle.manifestSha256 === authorization.manifest_sha256 &&
    runnerLaunchAuthorizationV1MatchesReleaseAttestationShape(
      authorization,
      bundle.releaseVerificationAttestation
    ) &&
    bundle.backendEntrypoint === authorization.backend_entrypoint &&
    bundle.backendEntrypointSha256 === authorization.backend_entrypoint_sha256
  if (!matchesAuthorization) rejectAttestation('Resolved release differs from launch authorization')

  try {
    const bundleRoot = await realpath(bundle.rootPath)
    const rootStat = await lstat(bundleRoot)
    if (!rootStat.isDirectory()) rejectAttestation('Resolved bundle root is not a directory.')

    const requestedEntrypoint = resolve(bundleRoot, authorization.backend_entrypoint)
    const requestedStat = await lstat(requestedEntrypoint)
    if (requestedStat.isSymbolicLink() || !requestedStat.isFile()) {
      rejectAttestation('Backend entrypoint must be a regular non-symlink file.')
    }
    const entrypointPath = await realpath(requestedEntrypoint)
    if (!isContainedPath(bundleRoot, entrypointPath)) {
      throw new RunnerFault(
        'PLUGIN_UNSAFE_BUNDLE_PATH',
        'Backend entrypoint escapes bundle root.',
        false
      )
    }
    if ((await hashFile(entrypointPath)) !== authorization.backend_entrypoint_sha256) {
      throw new RunnerFault('PLUGIN_CHECKSUM_MISMATCH', 'Backend entrypoint hash mismatch.', false)
    }

    return { authorization, bundleRoot, entrypointPath }
  } catch (error) {
    if (error instanceof RunnerFault) throw error
    return rejectAttestation('Backend entrypoint could not be attested.')
  }
}
