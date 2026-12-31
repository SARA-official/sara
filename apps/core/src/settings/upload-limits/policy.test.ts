import { describe, expect, it } from 'vitest'
import {
  ChatUploadLimitPolicyError,
  resolveChatUploadLimitPolicy,
  validateChatUploadLimitPatch,
} from './policy'

const MiB = 1024 * 1024
const seed = {
  productDefaults: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  hardCeilings: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
}

describe('resolveChatUploadLimitPolicy', () => {
  it('preserves current limits as product, platform maximum and hard seeds', () => {
    const result = resolveChatUploadLimitPolicy(seed)

    expect(result.effective).toEqual(seed.productDefaults)
    expect(result.platformMaximums).toEqual(seed.hardCeilings)
    expect(result.fields.maxFileBytes.source).toBe('product_default')
  })

  it('resolves nullable inheritance independently for every field', () => {
    const result = resolveChatUploadLimitPolicy({
      ...seed,
      platformDefaults: {
        maxFilesPerMessage: 40,
        maxAggregateBytes: 200 * MiB,
        maxFileBytes: 20 * MiB,
      },
      tenantOverrides: {
        maxFilesPerMessage: 12,
        maxAggregateBytes: null,
        maxFileBytes: 10 * MiB,
      },
      tenantRevision: 7,
    })

    expect(result.effective).toEqual({
      maxFilesPerMessage: 12,
      maxAggregateBytes: 200 * MiB,
      maxFileBytes: 10 * MiB,
    })
    expect(result.fields.maxFilesPerMessage.source).toBe('tenant_override')
    expect(result.fields.maxAggregateBytes.source).toBe('platform_default')
    expect(result.tenantRevision).toBe(7)
  })

  it('rejects a tenant value above the platform maximum instead of silently clamping it', () => {
    expect(() =>
      resolveChatUploadLimitPolicy({
        ...seed,
        platformMaximums: { maxFilesPerMessage: 10 },
        platformDefaults: { maxFilesPerMessage: 10 },
        tenantOverrides: { maxFilesPerMessage: 11 },
      })
    ).toThrowError(ChatUploadLimitPolicyError)
  })

  it('rejects an effective per-file limit above the aggregate limit', () => {
    expect(() =>
      resolveChatUploadLimitPolicy({
        ...seed,
        tenantOverrides: {
          maxAggregateBytes: 5 * MiB,
          maxFileBytes: 10 * MiB,
        },
      })
    ).toThrow(/maxFileBytes cannot exceed maxAggregateBytes/)
  })
})

describe('validateChatUploadLimitPatch', () => {
  it('normalizes a reasoned revisioned inheritance patch', () => {
    expect(
      validateChatUploadLimitPatch({
        expected_revision: 3,
        reason: '  inherit platform policy  ',
        values: { maxFileBytes: null },
      })
    ).toEqual({
      expectedRevision: 3,
      reason: 'inherit platform policy',
      values: { maxFileBytes: null },
    })
  })

  it('rejects unversioned, unreasoned and unknown-field mutations', () => {
    expect(() => validateChatUploadLimitPatch({ values: { maxFileBytes: 10 } })).toThrow()
    expect(() =>
      validateChatUploadLimitPatch({
        expected_revision: 0,
        reason: 'valid reason',
        values: { unlimited: true },
      })
    ).toThrow(/Unknown limit field/)
  })
})
