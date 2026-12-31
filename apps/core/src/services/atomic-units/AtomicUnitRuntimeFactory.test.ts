import { describe, expect, it } from 'vitest'

import { atomicUnitShadowArtifactFingerprint } from './AtomicUnitRuntimeFactory'

describe('AtomicUnitRuntimeFactory', () => {
  it('uses a domain-separated stable shadow-artifact fingerprint', () => {
    expect(atomicUnitShadowArtifactFingerprint({ units: ['a', 'b'] })).toMatch(/^[a-f0-9]{64}$/)
    expect(atomicUnitShadowArtifactFingerprint({ units: ['a', 'b'] })).toBe(
      atomicUnitShadowArtifactFingerprint({ units: ['a', 'b'] })
    )
    expect(atomicUnitShadowArtifactFingerprint({ units: ['b', 'a'] })).not.toBe(
      atomicUnitShadowArtifactFingerprint({ units: ['a', 'b'] })
    )
  })
})
