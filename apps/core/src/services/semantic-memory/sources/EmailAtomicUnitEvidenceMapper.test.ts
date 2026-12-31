import { describe, expect, it } from 'vitest'

import type { AtomicUnitCandidateV1, ObjectRef } from '../../atomic-units/AtomicUnitTypes'
import {
  EmailAtomicUnitEvidenceMapper,
  EmailAtomicUnitEvidenceMapperError,
  type EmailAtomicUnitEvidenceBasis,
} from './EmailAtomicUnitEvidenceMapper'
import {
  EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
  EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  type EmailAuthorship,
  type EmailEvidence,
  type EmailExtractionCandidate,
} from './EmailSemanticSourceContracts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const MESSAGE_REF_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_REF_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const ACCOUNT_ID = '66666666-6666-4666-8666-666666666666'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const ACTOR = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'google',
  externalParticipantKey: 'author@example.com',
})
const QUOTED = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'google',
  externalParticipantKey: 'quoted@example.com',
})
const GROUP = deriveEmailThreadIndependenceGroupId({
  tenantId: TENANT,
  threadObjectRefId: THREAD_REF_ID,
})

const messageRef: ObjectRef = {
  tenant_id: TENANT,
  object_type: 'email_message',
  object_id: MESSAGE_ID,
}
const segmentRef: ObjectRef = {
  tenant_id: TENANT,
  object_type: 'source_text_segment',
  object_id: 'clean-body-segment-1',
}

function generation() {
  return {
    schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant' as const,
    ownerUserId: null,
    objectRefId: MESSAGE_REF_ID,
    sourceFamily: 'email_message' as const,
    sourceObjectType: 'email_message' as const,
    sourceObjectId: MESSAGE_ID,
    sourceHash: HASH_A,
    sourceVersion: '4',
    processingRevision: HASH_B,
    observedAt: '2026-08-07T08:00:00.000Z',
    recordedAt: '2026-08-07T08:01:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH_C,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    processingOutcome: 'processing' as const,
    sourceAccountId: ACCOUNT_ID,
    providerMessageId: 'provider-message-1',
    threadObjectId: THREAD_ID,
    direction: 'inbound' as const,
    sender: { sourceParticipantRef: ACTOR, addressNorm: 'author@example.com' },
    recipients: [{ sourceParticipantRef: QUOTED, addressNorm: 'quoted@example.com' }],
  }
}

function candidate(): AtomicUnitCandidateV1 {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    tenant_id: TENANT,
    state: 'pending',
    meaning: {
      subject: messageRef,
      label: { key: 'chat.open_question', version: 1 },
      unit_type: 'open_question',
      value: { type: 'string', value: 'Can the proposal ship Friday?' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-08-07T08:00:00.000Z',
    },
    scopes: { primary: { class: 'message', ref: messageRef }, additional: [] },
    source_refs: [atomicWhole(messageRef)],
    evidence_refs: [atomicWhole(messageRef)],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'thread_scoped',
    origin: { kind: 'extractor', key: 'email.semantic.extractor', version: '1' },
    semantic_fingerprint: HASH_B,
    idempotency_key: 'email-message-1:question-1',
    reason_code: 'deterministic_extraction',
    limitations: [],
  }
}

function atomicWhole(object: ObjectRef) {
  return {
    object,
    source_version: '4',
    source_hash: HASH_A,
    locator: { type: 'whole_object' as const },
    role: 'supporting' as const,
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'connected_provider' as const,
    allowed_use: ['candidate_generation' as const, 'audit' as const],
  }
}

function envelope(
  evidence: EmailEvidence,
  authorship: EmailAuthorship = {
    kind: 'authored',
    sourceActorRef: ACTOR,
    attributedParticipantRef: null,
  }
): EmailExtractionCandidate {
  return {
    schema: EMAIL_EXTRACTION_CANDIDATE_SCHEMA,
    candidate: candidate(),
    sourceGeneration: generation(),
    evidence: [evidence],
    authorship,
    subjectResolution: null,
    independenceGroupId: GROUP,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    admissionPolicyHash: HASH_C,
  }
}

function basis(
  evidence: EmailEvidence,
  overrides: Partial<EmailAtomicUnitEvidenceBasis> = {}
): EmailAtomicUnitEvidenceBasis {
  return {
    evidence,
    authorship: {
      kind: 'authored',
      sourceActorRef: ACTOR,
      attributedParticipantRef: null,
    },
    sourceVersions: [{ object: messageRef, sourceVersion: '4' }],
    sensitivity: 'normal',
    observedAt: '2026-08-07T08:00:00.000Z',
    ...overrides,
  }
}

describe('EmailAtomicUnitEvidenceMapper', () => {
  it('maps clean-body offsets to canonical span evidence and overwrites model refs', () => {
    const evidence: EmailEvidence = {
      kind: 'text_span',
      messageRef,
      segmentRef,
      startOffset: 8,
      endOffset: 27,
      sourceHash: HASH_A,
    }
    const mapped = new EmailAtomicUnitEvidenceMapper().map({
      envelope: envelope(evidence),
      bases: [basis(evidence, { coordinateSpace: 'clean_body' })],
      expectedIndependenceGroupId: GROUP,
    })

    expect(mapped.candidate.source_refs).toHaveLength(1)
    expect(mapped.candidate.source_refs[0]).toMatchObject({
      object: messageRef,
      source_version: '4',
      locator: { type: 'whole_object' },
      role: 'contextual',
    })
    expect(mapped.candidate.evidence_refs).toEqual([
      expect.objectContaining({
        object: messageRef,
        source_hash: HASH_A,
        visibility_scope: 'tenant',
        sensitivity: 'normal',
        locator: {
          type: 'text_span',
          segment_ref: segmentRef,
          start_offset: 8,
          end_offset: 27,
        },
      }),
    ])
  })

  it('never translates raw-body offsets into clean-body evidence', () => {
    const evidence: EmailEvidence = {
      kind: 'text_span',
      messageRef,
      segmentRef,
      startOffset: 1,
      endOffset: 5,
      sourceHash: HASH_A,
    }
    expect(() =>
      new EmailAtomicUnitEvidenceMapper().map({
        envelope: envelope(evidence),
        bases: [basis(evidence, { coordinateSpace: 'raw_body' })],
        expectedIndependenceGroupId: GROUP,
      })
    ).toThrowError(
      expect.objectContaining<Partial<EmailAtomicUnitEvidenceMapperError>>({
        code: 'EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN',
      })
    )
  })

  it('requires exact quoted and forwarded authorship established by the trusted basis', () => {
    const evidence: EmailEvidence = {
      kind: 'text_span',
      messageRef,
      segmentRef,
      startOffset: 2,
      endOffset: 12,
      sourceHash: HASH_A,
    }
    const quoted: EmailAuthorship = {
      kind: 'quoted',
      sourceActorRef: ACTOR,
      attributedParticipantRef: QUOTED,
    }
    const mapper = new EmailAtomicUnitEvidenceMapper()
    expect(() =>
      mapper.map({
        envelope: envelope(evidence, quoted),
        bases: [basis(evidence, { coordinateSpace: 'clean_body' })],
        expectedIndependenceGroupId: GROUP,
      })
    ).toThrowError(
      expect.objectContaining<Partial<EmailAtomicUnitEvidenceMapperError>>({
        code: 'EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH',
      })
    )
    expect(
      mapper.map({
        envelope: envelope(evidence, quoted),
        bases: [basis(evidence, { authorship: quoted, coordinateSpace: 'clean_body' })],
        expectedIndependenceGroupId: GROUP,
      }).authorship
    ).toEqual(quoted)

    const forwarded: EmailAuthorship = {
      kind: 'forwarded',
      sourceActorRef: ACTOR,
      attributedParticipantRef: QUOTED,
    }
    expect(() =>
      mapper.map({
        envelope: envelope(evidence, forwarded),
        bases: [basis(evidence, { authorship: quoted, coordinateSpace: 'clean_body' })],
        expectedIndependenceGroupId: GROUP,
      })
    ).toThrowError(
      expect.objectContaining<Partial<EmailAtomicUnitEvidenceMapperError>>({
        code: 'EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH',
      })
    )
    expect(
      mapper.map({
        envelope: envelope(evidence, forwarded),
        bases: [basis(evidence, { authorship: forwarded, coordinateSpace: 'clean_body' })],
        expectedIndependenceGroupId: GROUP,
      }).authorship
    ).toEqual(forwarded)
  })

  it('retains attachment, asset-version, page and table identity', () => {
    const attachmentRef: ObjectRef = {
      tenant_id: TENANT,
      object_type: 'email_attachment',
      object_id: 'attachment-1',
    }
    const assetVersionRef: ObjectRef = {
      tenant_id: TENANT,
      object_type: 'asset_version',
      object_id: 'asset-version-1',
    }
    const pageEvidence: EmailEvidence = {
      kind: 'page',
      attachmentRef,
      assetVersionRef,
      pageRef: {
        tenant_id: TENANT,
        object_type: 'prepared_document_page',
        object_id: 'page-2',
      },
      pageNumber: 2,
      textHash: HASH_B,
    }
    const mapped = new EmailAtomicUnitEvidenceMapper().map({
      envelope: envelope(pageEvidence),
      bases: [
        basis(pageEvidence, {
          sourceVersions: [
            { object: attachmentRef, sourceVersion: '2' },
            { object: assetVersionRef, sourceVersion: '7' },
          ],
        }),
      ],
      expectedIndependenceGroupId: GROUP,
    })

    expect(mapped.candidate.source_refs[0]).toMatchObject({
      object: attachmentRef,
      source_version: '2',
    })
    expect(mapped.candidate.evidence_refs[0]).toMatchObject({
      object: assetVersionRef,
      source_version: '7',
      source_hash: HASH_B,
      locator: { type: 'document_page', page_ref: pageEvidence.pageRef },
    })

    const tableEvidence: EmailEvidence = {
      kind: 'table',
      attachmentRef,
      assetVersionRef,
      tableRef: {
        tenant_id: TENANT,
        object_type: 'prepared_document_table',
        object_id: 'table-1',
      },
      rowKey: 'row-2',
      columnKey: 'amount',
      textHash: HASH_B,
    }
    const tableMapped = new EmailAtomicUnitEvidenceMapper().map({
      envelope: envelope(tableEvidence),
      bases: [
        basis(tableEvidence, {
          sourceVersions: [
            { object: attachmentRef, sourceVersion: '2' },
            { object: assetVersionRef, sourceVersion: '7' },
          ],
        }),
      ],
      expectedIndependenceGroupId: GROUP,
    })
    expect(tableMapped.candidate.evidence_refs[0]).toMatchObject({
      object: assetVersionRef,
      source_version: '7',
      source_hash: HASH_B,
      locator: {
        type: 'table_cell',
        table_ref: tableEvidence.tableRef,
        row_key: 'row-2',
        column_key: 'amount',
      },
    })
  })

  it('requires thread candidates to cite at least one exact message in their independence group', () => {
    const attachmentRef: ObjectRef = {
      tenant_id: TENANT,
      object_type: 'email_attachment',
      object_id: 'attachment-1',
    }
    const assetVersionRef: ObjectRef = {
      tenant_id: TENANT,
      object_type: 'asset_version',
      object_id: 'asset-version-1',
    }
    const pageEvidence: EmailEvidence = {
      kind: 'page',
      attachmentRef,
      assetVersionRef,
      pageRef: {
        tenant_id: TENANT,
        object_type: 'prepared_document_page',
        object_id: 'page-1',
      },
      pageNumber: 1,
      textHash: HASH_B,
    }
    const threadEnvelope = {
      ...envelope(pageEvidence),
      sourceGeneration: {
        schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
        tenantId: TENANT,
        workspaceKey: WORKSPACE,
        scopeKind: 'tenant',
        ownerUserId: null,
        objectRefId: THREAD_REF_ID,
        sourceFamily: 'email_thread',
        sourceObjectType: 'email_thread',
        sourceObjectId: THREAD_ID,
        sourceHash: HASH_A,
        sourceVersion: '4',
        processingRevision: HASH_B,
        observedAt: '2026-08-07T08:00:00.000Z',
        recordedAt: '2026-08-07T08:01:00.000Z',
        deleted: false,
        noAiUsage: false,
        admissionPolicyHash: HASH_C,
        admissionPolicyRevision: `rules.sha256:${HASH_C}`,
        processingOutcome: 'processing',
        sourceAccountId: ACCOUNT_ID,
        providerThreadId: 'provider-thread-1',
      },
    } as EmailExtractionCandidate

    expect(() =>
      new EmailAtomicUnitEvidenceMapper().map({
        envelope: threadEnvelope,
        bases: [
          basis(pageEvidence, {
            sourceVersions: [
              { object: attachmentRef, sourceVersion: '1' },
              { object: assetVersionRef, sourceVersion: '1' },
            ],
          }),
        ],
        expectedIndependenceGroupId: GROUP,
      })
    ).toThrowError(
      expect.objectContaining<Partial<EmailAtomicUnitEvidenceMapperError>>({
        code: 'EMAIL_THREAD_MESSAGE_EVIDENCE_REQUIRED',
      })
    )
  })

  it('rejects cross-tenant evidence and a different thread independence group', () => {
    const evidence: EmailEvidence = {
      kind: 'message',
      messageRef,
      sourceHash: HASH_A,
    }
    expect(() =>
      new EmailAtomicUnitEvidenceMapper().map({
        envelope: {
          ...envelope(evidence),
          evidence: [
            {
              ...evidence,
              messageRef: { ...messageRef, tenant_id: OTHER_TENANT },
            },
          ],
        },
        bases: [basis(evidence)],
        expectedIndependenceGroupId: GROUP,
      })
    ).toThrow()
    expect(() =>
      new EmailAtomicUnitEvidenceMapper().map({
        envelope: envelope(evidence),
        bases: [basis(evidence)],
        expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
          tenantId: TENANT,
          threadObjectRefId: '88888888-8888-4888-8888-888888888888',
        }),
      })
    ).toThrowError(
      expect.objectContaining<Partial<EmailAtomicUnitEvidenceMapperError>>({
        code: 'EMAIL_EVIDENCE_INDEPENDENCE_GROUP_MISMATCH',
      })
    )
  })
})

it('maps speaker-view UTF16 locators while rejecting quote/signature and coordinate laundering',()=>{
 const text='Ben agrees 👩 with the schedule.'
 const evidence:EmailEvidence={kind:'text_span',messageRef,segmentRef:{...segmentRef,object_type:'email_message_segment'},startOffset:0,endOffset:text.length,sourceHash:HASH_A}
 const speaker={kind:'inline_reply' as const,authorEmail:'ben@reply.invalid',authorName:'Ben',confidence:'high' as const}
 const actor=deriveEmailSourceParticipantRef({tenantId:TENANT,sourceProvider:'google',externalParticipantKey:speaker.authorEmail})
 const authored={kind:'authored' as const,sourceActorRef:actor,attributedParticipantRef:null}
 const trusted=basis(evidence,{coordinateSpace:'speaker_view',promptText:text,speaker,authorship:authored})
 const sourceEnvelope=envelope(evidence,authored)
 if(sourceEnvelope.sourceGeneration.sourceFamily!=='email_message')throw new Error('fixture')
 sourceEnvelope.sourceGeneration.sender={sourceParticipantRef:actor,addressNorm:speaker.authorEmail}
 const map=(source:EmailAtomicUnitEvidenceBasis)=>new EmailAtomicUnitEvidenceMapper().map({envelope:sourceEnvelope,bases:[source],expectedIndependenceGroupId:GROUP})
 expect(()=>map({...trusted,speaker:{...speaker,authorEmail:'foreign@reply.invalid'}})).toThrow('EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH')
 expect(map(trusted).candidate.evidence_refs[0].locator).toEqual({type:'text_span',segment_ref:evidence.segmentRef,start_offset:0,end_offset:text.length})
 for(const forged of [{...trusted,speaker:{...speaker,kind:'quoted' as const}}, {...trusted,speaker:{...speaker,kind:'quoted_signature' as const}},
  {...trusted,speaker:{...speaker,confidence:'low' as const}}, {...trusted,speaker:{...speaker,authorEmail:null}},
  {...trusted,coordinateSpace:'clean_body' as const},{...trusted,coordinateSpace:'raw_body' as const}])
  expect(()=>map(forged)).toThrow('EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN')
})
