import { describe, expect, it } from 'vitest'
import { canonicalJcs, sha256Digest, sha256DigestOfCanonical } from './canonicalization'

describe('canonicalJcs', () => {
  it('serializes object members sorted by UTF-16 code units', () => {
    expect(canonicalJcs({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    // 'A' (0x41) sorts before 'a' (0x61) — locale collation would invert or tie them.
    expect(canonicalJcs({ a: 1, A: 2 })).toBe('{"A":2,"a":1}')
    expect(canonicalJcs({ b: { z: 1, a: [2, { d: 1, c: 0 }] } })).toBe(
      '{"b":{"a":[2,{"c":0,"d":1}],"z":1}}'
    )
  })

  it('keeps array order and normalizes non-ASCII text without escaping', () => {
    expect(canonicalJcs([1, 2])).not.toBe(canonicalJcs([2, 1]))
    expect(canonicalJcs({ ä: 'ü' })).toBe('{"ä":"ü"}')
  })

  it('fails closed on cycles, non-finite numbers, undefined members and non-plain objects', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => canonicalJcs(cyclic)).toThrow(TypeError)
    expect(() => canonicalJcs({ n: Number.POSITIVE_INFINITY })).toThrow(TypeError)
    expect(() => canonicalJcs({ u: undefined })).toThrow(TypeError)
    expect(() => canonicalJcs(new Date())).toThrow(TypeError)
  })
})

describe('sha256Digest', () => {
  it('is stable under key insertion order and 64 lowercase hex', () => {
    const one = sha256Digest({ title: 'chart', spec: { a: 1, b: [1, { z: 1, y: 2 }] } })
    const other = sha256Digest({ spec: { b: [1, { y: 2, z: 1 }], a: 1 }, title: 'chart' })
    expect(one).toBe(other)
    expect(one).toMatch(/^[a-f0-9]{64}$/)
  })

  it('agrees with the canonical-string digest of the same payload', () => {
    const source = { outputs: ['svg', 'png'], type: 'chart' }
    expect(sha256Digest(source)).toBe(sha256DigestOfCanonical(canonicalJcs(source)))
  })

  it('separates payloads by any semantic JSON difference', () => {
    expect(sha256Digest({ a: 1 })).not.toBe(sha256Digest({ a: 2 }))
    expect(sha256Digest({ a: 1 })).not.toBe(sha256Digest({ a: '1' }))
    expect(sha256Digest(['x'])).not.toBe(sha256Digest('x'))
  })
})
