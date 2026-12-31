import { describe, expect, it } from 'vitest'

import type { AtomicUnitCandidateV1 } from '../../atomic-units/AtomicUnitTypes'
import {
  EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
  EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
  EMAIL_SOURCE_CONTINUATION_SCHEMA,
  EmailAuthorshipSchema,
  EmailEvidenceSchema,
  EmailExtractionCandidateSchema,
  EmailProcessingOutcomeSchema,
  EmailSemanticSourceGenerationSchema,
  EmailSourceContinuationSchema,
  EmailThreadDeltaSchema,
  deriveEmailSourceParticipantRef,
  deriveEmailThreadGeneration,
  deriveEmailThreadIndependenceGroupId,
} from './EmailSemanticSourceContracts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const MESSAGE_REF_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_REF_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const ACCOUNT_ID = '66666666-6666-4666-8666-666666666666'
const CONTACT_ID = '77777777-7777-4777-8777-777777777777'
const PARTICIPANT = deriveEmailSourceParticipantRef({
  tenantId: TENANT_ID,
  sourceProvider: 'microsoft',
  externalParticipantKey: 'person@example.com',
})
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)

function messageGeneration() {
  return {
    schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
    tenantId: TENANT_ID,
    workspaceKey: WORKSPACE_KEY,
    scopeKind: 'tenant' as const,
    ownerUserId: null,
    objectRefId: MESSAGE_REF_ID,
    sourceFamily: 'email_message' as const,
    sourceObjectType: 'email_message' as const,
    sourceObjectId: MESSAGE_ID,
    sourceHash: HASH_A,
    sourceVersion: '7',
    processingRevision: HASH_B,
    observedAt: '2026-08-07T08:00:00.000Z',
    recordedAt: '2026-08-07T08:01:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH_C,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    processingOutcome: 'processed_with_units' as const,
    sourceAccountId: ACCOUNT_ID,
    providerMessageId: '<provider-message-1@example.com>',
    threadObjectId: THREAD_ID,
    direction: 'inbound' as const,
    sender: { sourceParticipantRef: PARTICIPANT, addressNorm: 'person@example.com' },
    recipients: [
      {
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId: TENANT_ID,
          sourceProvider: 'microsoft',
          externalParticipantKey: 'workspace@example.com',
        }),
        addressNorm: 'workspace@example.com',
      },
    ],
  }
}

function messageMember(overrides: Record<string, unknown> = {}) {
  return {
    messageObjectRefId: MESSAGE_REF_ID,
    messageObjectId: MESSAGE_ID,
    sourceVersion: '7',
    sourceHash: HASH_A,
    ...overrides,
  }
}

function candidate(subjectType: 'contact' | 'email_message' = 'contact'): AtomicUnitCandidateV1 {
  const subject = {
    tenant_id: TENANT_ID,
    object_type: subjectType,
    object_id: subjectType === 'contact' ? CONTACT_ID : MESSAGE_ID,
  }
  const messageRef = {
    tenant_id: TENANT_ID,
    object_type: 'email_message' as const,
    object_id: MESSAGE_ID,
  }
  const source = {
    object: messageRef,
    source_version: '7',
    source_hash: HASH_A,
    locator: { type: 'whole_object' as const },
    role: 'supporting' as const,
    observed_at: '2026-08-07T08:00:00.000Z',
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'connected_provider' as const,
    allowed_use: ['candidate_generation' as const, 'audit' as const],
  }
  return {
    id: '88888888-8888-4888-8888-888888888888',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject,
      label: { key: 'contact.preference', version: 1 },
      unit_type: 'preference',
      value: { type: 'string', value: 'Prefers concise email updates' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-08-07T08:00:00.000Z',
    },
    scopes: { primary: { class: 'object', ref: subject }, additional: [] },
    source_refs: [{ ...source, role: 'contextual' }],
    evidence_refs: [source],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'object_scoped',
    origin: { kind: 'extractor', key: 'email.semantic.extractor', version: '1' },
    semantic_fingerprint: HASH_B,
    idempotency_key: 'email-message:message-1:preference-1',
    reason_code: 'deterministic_extraction',
    limitations: [],
  }
}

describe('Email semantic source contracts', () => {
  it('preserves a provider forwarding address when loading a discovered mail generation', () => {
    const addressNorm = 'test+forward_=billing=sara.test_user+contact3deedaf0@gmail.com'
    const recipient = {
      sourceParticipantRef: deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID,
        sourceProvider: 'google',
        externalParticipantKey: addressNorm,
      }),
      addressNorm,
    }
    const parsed = EmailSemanticSourceGenerationSchema.parse({
      ...messageGeneration(),
      recipients: [recipient],
    })

    expect(parsed.sourceFamily).toBe('email_message')
    if (parsed.sourceFamily === 'email_message') expect(parsed.recipients).toEqual([recipient])
  })

  it.each([
    'not-an-address',
    'test@@example.com',
    'test name@example.com',
    'test@example..com',
    ' test@example.com',
    'Test@example.com',
  ])('still rejects malformed or non-normalized participant identity %s', (addressNorm) => {
    expect(EmailSemanticSourceGenerationSchema.safeParse({
      ...messageGeneration(),
      recipients: [{ sourceParticipantRef: PARTICIPANT, addressNorm }],
    }).success).toBe(false)
  })

  it('preserves a complete 2001-message thread generation rather than applying a semantic array ceiling', () => {
    const orderedMessages = Array.from({ length: 2001 }, (_, index) => ({
      messageObjectRefId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
      messageObjectId: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
      sourceVersion: '1',
      sourceHash: HASH_A,
    }))
    expect(
      deriveEmailThreadGeneration({
        tenantId: TENANT_ID,
        threadObjectRefId: THREAD_REF_ID,
        threadObjectId: THREAD_ID,
        orderedMessages,
      }).orderedMessages
    ).toEqual(orderedMessages)
  })

  it('accepts every source recipient beyond the former 200-recipient semantic ceiling', () => {
    const original = messageGeneration()
    const recipients = Array.from({ length: 201 }, (_, index) => ({
      sourceParticipantRef: deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID,
        sourceProvider: 'microsoft',
        externalParticipantKey: `person-${index}@example.com`,
      }),
      addressNorm: `person-${index}@example.com`,
    }))
    const parsed = EmailSemanticSourceGenerationSchema.parse({ ...original, recipients })
    expect(parsed.sourceFamily).toBe('email_message')
    if (parsed.sourceFamily === 'email_message') expect(parsed.recipients).toEqual(recipients)
  })

  it('accepts exact source identity and all canonical processing outcomes', () => {
    expect(EmailSemanticSourceGenerationSchema.parse(messageGeneration())).toMatchObject({
      sourceFamily: 'email_message',
      sourceObjectType: 'email_message',
      sourceVersion: '7',
      processingRevision: HASH_B,
      admissionPolicyRevision: `rules.sha256:${HASH_C}`,
      admissionPolicyHash: HASH_C,
    })
    expect(EmailProcessingOutcomeSchema.options).toEqual([
      'eligible_unprocessed',
      'queued',
      'processing',
      'processed_zero_units',
      'processed_with_units',
      'partial',
      'failed_retryable',
      'failed_terminal',
      'blocked_policy',
      'stale_reprocess_required',
    ])
    expect(EmailProcessingOutcomeSchema.parse('processed_zero_units')).toBe('processed_zero_units')
  })

  it('rejects family/object mismatch, non-monotonic source versions and unknown fields', () => {
    expect(
      EmailSemanticSourceGenerationSchema.safeParse({
        ...messageGeneration(),
        sourceObjectType: 'email_thread',
      }).success
    ).toBe(false)
    expect(
      EmailSemanticSourceGenerationSchema.safeParse({ ...messageGeneration(), sourceVersion: '0' })
        .success
    ).toBe(false)
    expect(
      EmailSemanticSourceGenerationSchema.safeParse({
        ...messageGeneration(),
        sourceVersion: '007',
      }).success
    ).toBe(false)
    expect(
      EmailSemanticSourceGenerationSchema.safeParse({
        ...messageGeneration(),
        sender: { ...messageGeneration().sender, addressNorm: 'Person@example.com' },
      }).success
    ).toBe(false)
    expect(
      EmailSemanticSourceGenerationSchema.safeParse({
        ...messageGeneration(),
        modelContactId: CONTACT_ID,
      }).success
    ).toBe(false)
  })

  it('derives stable participant refs without exposing provider identity', () => {
    expect(PARTICIPANT).toMatch(/^email-participant:sha256:[a-f0-9]{64}$/)
    expect(
      deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID,
        sourceProvider: ' Microsoft ',
        externalParticipantKey: ' PERSON@example.com ',
      })
    ).toBe(PARTICIPANT)
    expect(PARTICIPANT).not.toContain('example.com')
  })

  it('requires exact message, span, page or table evidence with typed source chains', () => {
    expect(
      EmailEvidenceSchema.safeParse({
        kind: 'text_span',
        messageRef: {
          tenant_id: TENANT_ID,
          object_type: 'email_message',
          object_id: MESSAGE_ID,
        },
        segmentRef: {
          tenant_id: TENANT_ID,
          object_type: 'source_text_segment',
          object_id: 'segment-1',
        },
        startOffset: 4,
        endOffset: 19,
        sourceHash: HASH_A,
      }).success
    ).toBe(true)
    expect(
      EmailEvidenceSchema.safeParse({
        kind: 'page',
        attachmentRef: {
          tenant_id: TENANT_ID,
          object_type: 'email_attachment',
          object_id: 'attachment-1',
        },
        assetVersionRef: {
          tenant_id: TENANT_ID,
          object_type: 'asset_version',
          object_id: 'asset-version-1',
        },
        pageRef: {
          tenant_id: TENANT_ID,
          object_type: 'prepared_document_page',
          object_id: 'page-1',
        },
        pageNumber: 1,
        textHash: HASH_B,
      }).success
    ).toBe(true)
    expect(
      EmailEvidenceSchema.safeParse({
        kind: 'text_span',
        messageRef: {
          tenant_id: TENANT_ID,
          object_type: 'email_thread',
          object_id: THREAD_ID,
        },
        segmentRef: {
          tenant_id: TENANT_ID,
          object_type: 'source_text_segment',
          object_id: 'segment-1',
        },
        startOffset: 19,
        endOffset: 4,
        sourceHash: HASH_A,
      }).success
    ).toBe(false)
  })

  it('separates current authorship from quoted, forwarded and attributed speech', () => {
    expect(
      EmailAuthorshipSchema.safeParse({
        kind: 'authored',
        sourceActorRef: PARTICIPANT,
        attributedParticipantRef: null,
      }).success
    ).toBe(true)
    expect(
      EmailAuthorshipSchema.safeParse({
        kind: 'quoted',
        sourceActorRef: PARTICIPANT,
        attributedParticipantRef: null,
      }).success
    ).toBe(false)
  })

  it('hashes ordered thread generations and assigns one stable independence group', () => {
    const generation = deriveEmailThreadGeneration({
      tenantId: TENANT_ID,
      threadObjectRefId: THREAD_REF_ID,
      threadObjectId: THREAD_ID,
      orderedMessages: [messageMember()],
    })
    expect(generation.independenceGroupId).toBe(
      deriveEmailThreadIndependenceGroupId({
        tenantId: TENANT_ID,
        threadObjectRefId: THREAD_REF_ID,
      })
    )
    const changed = deriveEmailThreadGeneration({
      tenantId: TENANT_ID,
      threadObjectRefId: THREAD_REF_ID,
      threadObjectId: THREAD_ID,
      orderedMessages: [messageMember({ sourceHash: HASH_B })],
    })
    expect(changed.generationHash).not.toBe(generation.generationHash)
    expect(changed.independenceGroupId).toBe(generation.independenceGroupId)
    expect(() =>
      deriveEmailThreadGeneration({
        tenantId: TENANT_ID,
        threadObjectRefId: THREAD_REF_ID,
        threadObjectId: THREAD_ID,
        orderedMessages: [messageMember(), messageMember()],
      })
    ).toThrow()
  })

  it('keeps thread deltas and continuations bounded and tenant-bound', () => {
    const generation = deriveEmailThreadGeneration({
      tenantId: TENANT_ID,
      threadObjectRefId: THREAD_REF_ID,
      threadObjectId: THREAD_ID,
      orderedMessages: [messageMember()],
    })
    const continuation = {
      schema: EMAIL_SOURCE_CONTINUATION_SCHEMA,
      tenantId: TENANT_ID,
      sourceFamily: 'email_thread' as const,
      admissionPolicyRevision: `rules.sha256:${HASH_C}`,
      admissionPolicyHash: HASH_C,
      processingRevision: HASH_B,
      cursor: {
        observedAt: '2026-08-07T08:00:00.000Z',
        sourceObjectId: THREAD_ID,
      },
      limit: 100,
    }
    expect(EmailSourceContinuationSchema.parse(continuation).limit).toBe(100)
    expect(EmailSourceContinuationSchema.safeParse({ ...continuation, limit: 101 }).success).toBe(
      false
    )
    expect(
      EmailThreadDeltaSchema.safeParse({
        schema: 'sara.email-thread-delta.v1',
        previousGenerationHash: null,
        currentGeneration: generation,
        changedMessages: [messageMember()],
        continuation,
      }).success
    ).toBe(true)
    expect(
      EmailThreadDeltaSchema.safeParse({
        schema: 'sara.email-thread-delta.v1',
        previousGenerationHash: null,
        currentGeneration: generation,
        changedMessages: [messageMember()],
        continuation: {
          ...continuation,
          tenantId: '99999999-9999-4999-8999-999999999999',
        },
      }).success
    ).toBe(false)
    expect(
      EmailThreadDeltaSchema.safeParse({
        schema: 'sara.email-thread-delta.v1',
        previousGenerationHash: null,
        currentGeneration: generation,
        changedMessages: [messageMember(), messageMember()],
        continuation: null,
      }).success
    ).toBe(false)
  })

  it('keeps exact policy identity and blocks unresolved identity from current Contact facts', () => {
    const base = {
      schema: EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
      candidate: candidate(),
      sourceGeneration: messageGeneration(),
      evidence: [
        {
          kind: 'message' as const,
          messageRef: {
            tenant_id: TENANT_ID,
            object_type: 'email_message' as const,
            object_id: MESSAGE_ID,
          },
          sourceHash: HASH_A,
        },
      ],
      authorship: {
        kind: 'authored' as const,
        sourceActorRef: PARTICIPANT,
        attributedParticipantRef: null,
      },
      subjectResolution: { kind: 'deterministic' as const, contactId: CONTACT_ID },
      independenceGroupId: deriveEmailThreadIndependenceGroupId({
        tenantId: TENANT_ID,
        threadObjectRefId: THREAD_REF_ID,
      }),
      admissionPolicyRevision: `rules.sha256:${HASH_C}`,
      admissionPolicyHash: HASH_C,
    }
    expect(EmailExtractionCandidateSchema.parse(base).schema).toBe(
      EMAIL_EXTRACTION_CANDIDATE_SCHEMA
    )
    expect(
      EmailExtractionCandidateSchema.safeParse({ ...base, admissionPolicyHash: HASH_A }).success
    ).toBe(false)
    expect(
      EmailExtractionCandidateSchema.safeParse({
        ...base,
        subjectResolution: { kind: 'unresolved', sourceParticipantRef: PARTICIPANT },
      }).success
    ).toBe(false)
    expect(
      EmailExtractionCandidateSchema.safeParse({
        ...base,
        candidate: candidate('email_message'),
        subjectResolution: { kind: 'unresolved', sourceParticipantRef: PARTICIPANT },
      }).success
    ).toBe(true)
    expect(
      EmailExtractionCandidateSchema.safeParse({ ...base, subjectResolution: null }).success
    ).toBe(false)
    expect(
      EmailExtractionCandidateSchema.safeParse({
        ...base,
        evidence: [
          {
            ...base.evidence[0],
            messageRef: {
              ...base.evidence[0]!.messageRef,
              tenant_id: '99999999-9999-4999-8999-999999999999',
            },
          },
        ],
      }).success
    ).toBe(false)
  })
})
