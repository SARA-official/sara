import { describe, expect, it } from 'vitest'

import {
  deriveEmailSourceParticipantRef,
  EmailSemanticSourceGenerationSchema,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  contentSafeEmailSourceError,
  mapEmailAuthorship,
  mapEmailSourceGenerationParticipants,
  mapEmailSourceParticipants,
} from './PreparedAtomicUnitEmailSourceMapping'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const PROVIDER = 'google'

describe('Prepared Atomic Unit email source mapping', () => {
  it('normalizes each valid participant while retaining its source-chain role', () => {
    const participants = mapEmailSourceParticipants(TENANT_ID, PROVIDER, {
      from_email_norm: ' Sender@Example.COM ',
      to_emails_norm: [' Recipient@Example.com ', 42],
      cc_emails_norm: ['invalid-address', 'Copy@Example.com'],
      bcc_emails_norm: null,
    })

    expect(participants).toEqual([
      {
        role: 'sender',
        addressNorm: 'sender@example.com',
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: PROVIDER,
          externalParticipantKey: 'sender@example.com',
        }),
      },
      {
        role: 'to',
        addressNorm: 'recipient@example.com',
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: PROVIDER,
          externalParticipantKey: 'recipient@example.com',
        }),
      },
      {
        role: 'cc',
        addressNorm: 'copy@example.com',
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: PROVIDER,
          externalParticipantKey: 'copy@example.com',
        }),
      },
    ])
  })

  it('projects exact strict generation identities without leaking source-chain roles', () => {
    const identities = mapEmailSourceGenerationParticipants(TENANT_ID, PROVIDER, {
      from_email_norm: ' Sender@Example.COM ',
      to_emails_norm: [' Recipient@Example.com '],
      cc_emails_norm: [' Copy@Example.com '],
      bcc_emails_norm: [],
    })
    expect(identities).not.toBeNull()
    expect(identities?.sender).toEqual({
      sourceParticipantRef: deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID,
        sourceProvider: PROVIDER,
        externalParticipantKey: 'sender@example.com',
      }),
      addressNorm: 'sender@example.com',
    })
    expect(identities?.recipients).toEqual([
      {
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: PROVIDER,
          externalParticipantKey: 'recipient@example.com',
        }),
        addressNorm: 'recipient@example.com',
      },
      {
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: PROVIDER,
          externalParticipantKey: 'copy@example.com',
        }),
        addressNorm: 'copy@example.com',
      },
    ])

    expect(() =>
      EmailSemanticSourceGenerationSchema.parse({
        schema: 'sara.email-semantic-source-generation.v1',
        tenantId: TENANT_ID,
        workspaceKey: '00000000-0000-0000-0000-000000000000',
        scopeKind: 'tenant',
        ownerUserId: null,
        objectRefId: '22222222-2222-4222-8222-222222222222',
        sourceHash: 'a'.repeat(64),
        sourceVersion: '1',
        processingRevision: 'b'.repeat(64),
        observedAt: '2026-08-08T00:00:00.000Z',
        recordedAt: '2026-08-08T00:00:00.000Z',
        deleted: false,
        noAiUsage: false,
        admissionPolicyHash: 'c'.repeat(64),
        admissionPolicyRevision: `rules.sha256:${'c'.repeat(64)}`,
        processingOutcome: 'processing',
        sourceFamily: 'email_message',
        sourceObjectType: 'email_message',
        sourceObjectId: '33333333-3333-4333-8333-333333333333',
        sourceAccountId: '44444444-4444-4444-8444-444444444444',
        providerMessageId: 'provider-message-1',
        threadObjectId: '55555555-5555-4555-8555-555555555555',
        direction: 'inbound',
        sender: identities!.sender,
        recipients: identities!.recipients,
      })
    ).not.toThrow()
  })

  it('requires both a sender and at least one recipient for a generation projection', () => {
    expect(
      mapEmailSourceGenerationParticipants(TENANT_ID, PROVIDER, {
        from_email_norm: 'sender@example.com',
        to_emails_norm: [],
      })
    ).toBeNull()
  })

  it('maps canonical authorship from the normalized source participant, not a Contact id', () => {
    const authorship = mapEmailAuthorship(
      { source_provider: PROVIDER, from_email_norm: ' Author@Example.com ' },
      TENANT_ID
    )

    expect(authorship).toEqual({
      kind: 'authored',
      sourceActorRef: deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID,
        sourceProvider: PROVIDER,
        externalParticipantKey: 'author@example.com',
      }),
      attributedParticipantRef: null,
    })
    expect(authorship.sourceActorRef).not.toContain('author@example.com')
  })

  it('fails closed when authored email provenance is absent', () => {
    expect(() =>
      mapEmailAuthorship({ source_provider: PROVIDER, from_email_norm: null }, TENANT_ID)
    ).toThrow('EMAIL_PREPARED_SOURCE_AUTHOR_MISSING')
  })

  it('converts arbitrary errors into bounded content-safe codes', () => {
    const unsafe = new Error(`Provider rejected alice@example.com: ${'private '.repeat(20)}`)
    const safe = contentSafeEmailSourceError(unsafe, 'EMAIL_SOURCE_ERROR')

    expect(safe).toMatch(/^[A-Z0-9_]{1,64}$/)
    expect(safe).toHaveLength(64)
    expect(safe).not.toContain('@')
    expect(contentSafeEmailSourceError(null, 'EMAIL_SOURCE_ERROR')).toBe('EMAIL_SOURCE_ERROR')
  })
})
