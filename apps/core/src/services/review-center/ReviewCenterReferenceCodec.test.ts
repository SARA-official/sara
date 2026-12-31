import { describe, expect, it } from 'vitest'

import {
  ReviewCenterReferenceCodec,
  ReviewCenterReferenceError,
} from './ReviewCenterReferenceCodec'

const codec = new ReviewCenterReferenceCodec(
  'test-secret-that-is-longer-than-thirty-two-characters'
)

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function nonCanonicalBase64UrlAlias(reference: string): string {
  const decoded = Buffer.from(reference, 'base64url')
  const prefix = reference.slice(0, -1)
  for (const finalCharacter of BASE64URL_ALPHABET) {
    const candidate = `${prefix}${finalCharacter}`
    if (candidate !== reference && Buffer.from(candidate, 'base64url').equals(decoded)) {
      return candidate
    }
  }
  throw new Error('The fixture must have unused base64url tail bits.')
}

function tamperAuthenticatedBytes(reference: string): string {
  const tampered = Buffer.from(reference, 'base64url')
  const finalByte = tampered.length - 1
  tampered.writeUInt8(tampered.readUInt8(finalByte) ^ 1, finalByte)
  return tampered.toString('base64url')
}

describe('ReviewCenterReferenceCodec', () => {
  it('round-trips an opaque tenant-bound reference', () => {
    const reference = codec.encode({
      tenantId: 'tenant-a',
      kind: 'capability',
      values: ['moco.invoice.semantic', '2.0.0'],
    })

    expect(reference).not.toContain('moco')
    expect(codec.decode({ reference, tenantId: 'tenant-a', kind: 'capability' })).toEqual([
      'moco.invoice.semantic',
      '2.0.0',
    ])
  })

  it('rejects cross-tenant, wrong-kind, and tampered references', () => {
    const reference = codec.encode({
      tenantId: 'tenant-a',
      kind: 'atomic_object',
      values: ['object-ref-id'],
    })

    expect(() => codec.decode({ reference, tenantId: 'tenant-b', kind: 'atomic_object' })).toThrow(
      ReviewCenterReferenceError
    )
    expect(() => codec.decode({ reference, tenantId: 'tenant-a', kind: 'capability' })).toThrow(
      ReviewCenterReferenceError
    )
    expect(() =>
      codec.decode({
        reference: tamperAuthenticatedBytes(reference),
        tenantId: 'tenant-a',
        kind: 'atomic_object',
      })
    ).toThrow(ReviewCenterReferenceError)
  })

  it('rejects a non-canonical base64url alias for the authenticated bytes', () => {
    const reference = codec.encode({
      tenantId: 'tenant-a',
      kind: 'atomic_object',
      values: ['object-ref-id'],
    })
    const alias = nonCanonicalBase64UrlAlias(reference)

    expect(Buffer.from(alias, 'base64url')).toEqual(Buffer.from(reference, 'base64url'))
    expect(() =>
      codec.decode({ reference: alias, tenantId: 'tenant-a', kind: 'atomic_object' })
    ).toThrow(ReviewCenterReferenceError)
    expect(() =>
      codec.decode({ reference: ` ${reference}`, tenantId: 'tenant-a', kind: 'atomic_object' })
    ).toThrow(ReviewCenterReferenceError)
  })
})
