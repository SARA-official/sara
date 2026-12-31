import { afterEach, describe, expect, it } from 'vitest'

import type { CoreReleaseVerificationAttestation } from '@sara/plugin-contracts'

import { setStandInSink } from '../../src/service/announce'
import { CoreBoundReleaseResolver } from '../../src/service/release-resolver'
import { IDS, PLUGIN_SLUG, invocation, releaseVerificationAttestation } from '../helpers'

const authorization = () => invocation(new Date(Date.now() + 30_000)).launch_authorization

describe('Core-bound release resolver (TD-046 S3)', () => {
  const lines: string[] = []
  setStandInSink((line) => lines.push(line))
  afterEach(() => {
    lines.length = 0
  })

  it('binds the Core-sent attestation to the authorization and the local bundle directory', async () => {
    const resolver = new CoreBoundReleaseResolver('/srv/release/plugins', (id) =>
      id === IDS.attestation ? releaseVerificationAttestation : null
    )
    const bundle = await resolver.resolve(authorization())
    expect(bundle.rootPath).toBe(`/srv/release/plugins/${PLUGIN_SLUG}`)
    expect(bundle.releaseVerificationAttestation).toBe(releaseVerificationAttestation)
    expect(bundle.immutableReleaseId).toBe(IDS.release)
    expect(bundle.backendEntrypoint).toBe('backend/index.mjs')
    expect(lines.join('')).toContain('[PLUGIN-RUNNER-SERVICE][NOT-PRODUCTION]')
  })

  it('refuses when no attestation was sent with the claim', async () => {
    const resolver = new CoreBoundReleaseResolver('/srv/release/plugins', () => null)
    await expect(resolver.resolve(authorization())).rejects.toThrow(/No Core attestation/u)
  })

  it('refuses an attestation that does not match the authorization', async () => {
    const other: CoreReleaseVerificationAttestation = {
      ...releaseVerificationAttestation,
      bundle_sha256: 'f'.repeat(64),
    }
    const resolver = new CoreBoundReleaseResolver('/srv/release/plugins', () => other)
    await expect(resolver.resolve(authorization())).rejects.toThrow(/No Core attestation/u)
  })

  it('refuses a relative bundle root', () => {
    expect(() => new CoreBoundReleaseResolver('plugins', () => null)).toThrow(/absolute/u)
  })
})
