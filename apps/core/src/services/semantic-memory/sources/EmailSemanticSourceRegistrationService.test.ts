import { describe, expect, it, vi } from 'vitest'

import {
  EmailSemanticSourceRegistrationService,
  type CanonicalEmailSemanticSource,
  type RegisteredEmailSemanticObjectRef,
} from './EmailSemanticSourceRegistrationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OBJECT_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const PARENT_MESSAGE_ID = '55555555-5555-4555-8555-555555555555'
const OBJECT_REF_ID = '66666666-6666-4666-8666-666666666666'
const SOURCE_HASH = 'a'.repeat(64)
const OBSERVED_AT = new Date('2026-08-07T10:00:00.000Z')

function messageSource(
  overrides: Partial<CanonicalEmailSemanticSource> = {}
): CanonicalEmailSemanticSource {
  return {
    tenantId: TENANT_ID,
    sourceFamily: 'email_message',
    sourceObjectType: 'email_message',
    sourceObjectId: OBJECT_ID,
    sourceKind: 'provider_synced',
    sourceProvider: 'google',
    sourceExternalId: 'provider-message-1',
    sourceAccountId: ACCOUNT_ID,
    workspaceId: null,
    ownerUserId: null,
    creatorUserId: null,
    visibilityScope: 'tenant',
    noAiUsage: false,
    deletedAt: null,
    observedAt: OBSERVED_AT,
    sourceHash: SOURCE_HASH,
    providerMessageId: 'provider-message-1',
    threadObjectId: THREAD_ID,
    externalContainerIds: ['inbox', 'important'],
    parentMessageObjectId: null,
    ...overrides,
  } as CanonicalEmailSemanticSource
}

function objectRef(
  source: CanonicalEmailSemanticSource,
  overrides: Partial<RegisteredEmailSemanticObjectRef> = {}
): RegisteredEmailSemanticObjectRef {
  return {
    id: OBJECT_REF_ID,
    tenantId: source.tenantId,
    objectType: source.sourceObjectType,
    objectId: source.sourceObjectId,
    sourceHash: source.sourceHash,
    sourceVersion: 3,
    sourceAccountId: source.sourceAccountId,
    noAiUsage: source.noAiUsage,
    deletedAt: source.deletedAt,
    created: false,
    sourceChanged: false,
    ...overrides,
  }
}

describe('EmailSemanticSourceRegistrationService', () => {
  it('skips an exact deleted generation before reconciling its equal-time active hash or writing any ref', async () => {
    const source = messageSource({ deletedAt: OBSERVED_AT, sourceHash: 'b'.repeat(64) })
    const reader = { readCurrent: vi.fn().mockResolvedValue(source) }
    const writer = { upsertExact: vi.fn().mockResolvedValue(objectRef(source, { sourceHash: SOURCE_HASH })) }
    await expect(new EmailSemanticSourceRegistrationService(reader, writer).register({
      tenantId: TENANT_ID, sourceFamily: 'email_message', sourceObjectId: OBJECT_ID,
    })).resolves.toEqual({ status: 'skipped', reason: 'source_deleted' })
    expect(writer.upsertExact).not.toHaveBeenCalled()
    expect(reader.readCurrent).toHaveBeenCalledTimes(1)
  })

  it('validates exact tenant/source identity before treating deletion as a terminal skip', async () => {
    const writer = { upsertExact: vi.fn() }
    const source = messageSource({ tenantId: '77777777-7777-4777-8777-777777777777', deletedAt: OBSERVED_AT })
    await expect(new EmailSemanticSourceRegistrationService({ readCurrent: vi.fn().mockResolvedValue(source) }, writer)
      .register({ tenantId: TENANT_ID, sourceFamily: 'email_message', sourceObjectId: OBJECT_ID }))
      .resolves.toEqual({ status: 'skipped', reason: 'source_invalid' })
    expect(writer.upsertExact).not.toHaveBeenCalled()
  })
  it.each([
    messageSource(),
    {
      ...messageSource(),
      sourceFamily: 'email_thread' as const,
      sourceObjectType: 'email_thread' as const,
      providerThreadId: 'provider-thread-1',
      externalContainerIds: ['inbox'],
      parentMessageObjectId: null,
      providerMessageId: undefined,
      threadObjectId: undefined,
    } as unknown as CanonicalEmailSemanticSource,
    {
      ...messageSource(),
      sourceFamily: 'email_attachment' as const,
      sourceObjectType: 'email_attachment' as const,
      providerAttachmentId: 'provider-attachment-1',
      externalContainerIds: ['inbox'],
      parentMessageObjectId: PARENT_MESSAGE_ID,
      providerMessageId: undefined,
      threadObjectId: undefined,
    } as unknown as CanonicalEmailSemanticSource,
  ])(
    'preserves exact tenant, provider, account, container and parent identity for $sourceFamily',
    async (source) => {
      const reader = { readCurrent: vi.fn().mockResolvedValue(source) }
      const writer = { upsertExact: vi.fn().mockResolvedValue(objectRef(source)) }
      const service = new EmailSemanticSourceRegistrationService(reader, writer)

      await expect(
        service.register({
          tenantId: TENANT_ID,
          sourceFamily: source.sourceFamily,
          sourceObjectId: OBJECT_ID,
        })
      ).resolves.toMatchObject({
        status: 'registered',
        idempotent: true,
        source: {
          sourceAccountId: ACCOUNT_ID,
          externalContainerIds: source.externalContainerIds,
          parentMessageObjectId: source.parentMessageObjectId,
        },
        objectRef: { sourceHash: SOURCE_HASH, sourceVersion: 3 },
      })
      expect(writer.upsertExact).toHaveBeenCalledWith(source)
    }
  )

  it('fails closed on a missing or cross-tenant canonical source', async () => {
    const writer = { upsertExact: vi.fn() }
    const missing = new EmailSemanticSourceRegistrationService(
      { readCurrent: vi.fn().mockResolvedValue(undefined) },
      writer
    )
    await expect(
      missing.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'source_missing' })

    const crossTenant = new EmailSemanticSourceRegistrationService(
      {
        readCurrent: vi
          .fn()
          .mockResolvedValue(messageSource({ tenantId: '77777777-7777-4777-8777-777777777777' })),
      },
      writer
    )
    await expect(
      crossTenant.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'source_invalid' })
    expect(writer.upsertExact).not.toHaveBeenCalled()
  })

  it('fails closed when the canonical observation changes during object-ref registration', async () => {
    const initial = messageSource()
    const changed = {
      ...initial,
      sourceHash: 'f'.repeat(64),
      observedAt: new Date(initial.observedAt.getTime() + 1_000),
    }
    const reader = {
      readCurrent: vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(changed),
    }
    const writer = { upsertExact: vi.fn().mockResolvedValue(objectRef(initial)) }
    const service = new EmailSemanticSourceRegistrationService(reader, writer)

    await expect(
      service.register({
        tenantId: initial.tenantId,
        sourceFamily: initial.sourceFamily,
        sourceObjectId: initial.sourceObjectId,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'source_invalid' })
    expect(writer.upsertExact).toHaveBeenCalledTimes(1)
    expect(reader.readCurrent).toHaveBeenCalledTimes(2)
  })

  it('rejects a writer result that drifts from canonical source identity', async () => {
    const source = messageSource()
    const service = new EmailSemanticSourceRegistrationService(
      { readCurrent: vi.fn().mockResolvedValue(source) },
      {
        upsertExact: vi.fn().mockResolvedValue(objectRef(source, { sourceHash: 'b'.repeat(64) })),
      }
    )
    await expect(
      service.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({ status: 'skipped', reason: 'object_ref_identity_mismatch' })
  })

  it('normalizes writer failures without exposing source content', async () => {
    const service = new EmailSemanticSourceRegistrationService(
      { readCurrent: vi.fn().mockResolvedValue(messageSource()) },
      { upsertExact: vi.fn().mockRejectedValue(new Error('provider body leaked')) }
    )
    await expect(
      service.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({ status: 'failed', reason: 'object_ref_write_failed' })
  })

  it('exposes internal invariant codes as detail while keeping provider messages sealed', async () => {
    const service = new EmailSemanticSourceRegistrationService(
      { readCurrent: vi.fn().mockResolvedValue(messageSource()) },
      {
        upsertExact: vi
          .fn()
          .mockRejectedValue(new Error('EMAIL_SOURCE_STALE_SETTLEMENT_CLAIM_LOST')),
      }
    )
    await expect(
      service.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({
      status: 'failed',
      reason: 'object_ref_write_failed',
      detail: 'EMAIL_SOURCE_STALE_SETTLEMENT_CLAIM_LOST',
    })

    const readFailure = new EmailSemanticSourceRegistrationService(
      { readCurrent: vi.fn().mockRejectedValue(new Error('provider failure')) },
      { upsertExact: vi.fn() }
    )
    await expect(
      readFailure.register({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: OBJECT_ID,
      })
    ).resolves.toEqual({ status: 'failed', reason: 'source_read_failed' })
  })
})
