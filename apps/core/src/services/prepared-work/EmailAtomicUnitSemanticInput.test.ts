import { describe, expect, it } from 'vitest'

import type { EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import type { EmailSemanticSourceGeneration } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  buildEmailAtomicUnitSemanticInput,
  serializeEmailAtomicUnitSemanticInput,
} from './EmailAtomicUnitSemanticInput'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const MESSAGE = '22222222-2222-4222-8222-222222222222'
const THREAD = '33333333-3333-4333-8333-333333333333'
const SOURCE_REF = '44444444-4444-4444-8444-444444444444'
const SEGMENT = '55555555-5555-4555-8555-555555555555'
const PARTICIPANT = `email-participant:sha256:${'a'.repeat(64)}`
const HASH = 'b'.repeat(64)

describe('EmailAtomicUnitSemanticInput', () => {
  it('supplies available raw text only for assessment when no knowledge basis exists', () => {
    const input = fixture('email_message', '')
    input.preparedSource = { ...input.preparedSource, evidenceBases: [], context: {
      ...input.preparedSource.context, assessmentInput: { untrustedText: 'SVS: bis morgen abholen.' },
      metadata: { assessment_only: true },
    } }
    expect(buildEmailAtomicUnitSemanticInput(input)).toMatchObject({ bases: [], assessment_only: true,
      assessment_current_mail: { untrusted_text: 'SVS: bis morgen abholen.' }, direction: 'inbound' })
  })

  it('exposes a later message subject verbatim as its own source basis', () => {
    const input = fixture('email_thread', 'First body')
    const later = basis('66666666-6666-4666-8666-666666666666', 'Later body')
    if (later.evidence.kind !== 'text_span') throw new Error('fixture')
    const subject: EmailAtomicUnitEvidenceBasis = {
      ...later,
      coordinateSpace: undefined,
      promptText: '  Later subject decision  ',
      evidence: {
        kind: 'message_field',
        messageRef: later.evidence.messageRef,
        fieldName: 'subject',
        fieldHash: HASH,
        sourceHash: HASH,
      },
    }
    input.preparedSource = {
      ...input.preparedSource,
      evidenceBases: [input.preparedSource.evidenceBases[0]!, subject, later],
    }
    const built = buildEmailAtomicUnitSemanticInput(input)
    expect(built.bases.map((entry) => [entry.source_field, entry.untrusted_text])).toEqual([
      [undefined, 'First body'],
      ['subject', '  Later subject decision  '],
      [undefined, 'Later body'],
    ])
    expect(built.bases[1]!.message_index).toBe(built.bases[2]!.message_index)
    expect(built.bases[1]!.message_index).not.toBe(built.bases[0]!.message_index)
  })

  it('builds a full message payload from clean prepared text without source identities', () => {
    const built = buildEmailAtomicUnitSemanticInput(fixture('email_message', 'x'.repeat(3_000)))
    expect(built).toMatchObject({
      source_family: 'email_message',
      direction: 'inbound',
      sender_index: 0,
    })
    expect(built.subject).toHaveLength(600)
    expect(built.bases[0]?.untrusted_text).toHaveLength(3_000)
    const serialized = serializeEmailAtomicUnitSemanticInput(built)
    expect(serialized).not.toContain(TENANT)
    expect(serialized).not.toContain(MESSAGE)
    expect(serialized).not.toContain(SEGMENT)
    expect(serialized).not.toContain(SOURCE_REF)
    expect(serialized).not.toContain('canonicalContactObjectRefIds')
  })

  it('keeps complete sibling context separate from current-mail evidence', () => {
    const input = fixture('email_message', 'Current mail is the only evidence.')
    input.preparedSource = { ...input.preparedSource, context: {
      ...input.preparedSource.context,
      threadContext: [{ senderAddressNorm: 'context@example.com', observedAt: '2026-10-01T12:00:00.000Z',
        subject: 'Reference subject', untrustedText: 'Original sibling text. '.repeat(400) }],
    } }
    const built = buildEmailAtomicUnitSemanticInput(input)
    expect(built.bases).toHaveLength(input.preparedSource.evidenceBases.length)
    expect(built.bases.every(basis => !basis.untrusted_text.includes('Original sibling'))).toBe(true)
    expect(built.message_summaries).toHaveLength(1)
    expect(built.message_summaries?.[0]?.summary).toContain('Original sibling text. '.repeat(400))
  })

  it('builds ordered thread summaries from the first bounded basis per message', () => {
    const base = fixture('email_thread', 'first message')
    const input = {
      ...base,
      preparedSource: {
        ...base.preparedSource,
        evidenceBases: [
          ...base.preparedSource.evidenceBases,
          basis('66666666-6666-4666-8666-666666666666', 'second message'),
        ],
      },
    }
    const built = buildEmailAtomicUnitSemanticInput(input)
    expect(built.source_family).toBe('email_thread')
    expect(built.message_summaries?.map((summary) => summary.summary)).toEqual([
      'first message',
      'second message',
    ])
  })

  it.each(['email_message', 'email_thread'] as const)(
    'preserves all %s bases and participants',
    (family) => {
      const input = fixture(family, 'long source tail'.repeat(300))
      input.preparedSource = {
        ...input.preparedSource,
        evidenceBases: Array.from({ length: 65 }, (_, index) =>
          basis(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, `fact ${index}`)
        ),
        context: {
          ...input.preparedSource.context,
          participants: Array.from({ length: 65 }, (_, index) => ({
            sourceParticipantRef: `participant-${index}`,
            addressNorm: `p${index}@example.test`,
            canonicalContactObjectRefIds: [],
          })),
        },
      }
      const built = buildEmailAtomicUnitSemanticInput(input)
      expect(built.bases).toHaveLength(65)
      expect(built.bases[64]?.untrusted_text).toBe('fact 64')
      expect(built.participants).toHaveLength(65)
      if (family === 'email_thread') expect(built.message_summaries).toHaveLength(65)
    }
  )

  it('fails closed when no clean-body prompt text exists', () => {
    const input = fixture('email_message', '')
    expect(() => buildEmailAtomicUnitSemanticInput(input)).toThrow(
      'EMAIL_EXTRACTION_CLEAN_BASIS_MISSING'
    )
  })
})

function fixture(
  family: 'email_message' | 'email_thread',
  text: string
): {
  claim: PreparedAtomicUnitEmailMaterializationClaim
  preparedSource: PreparedEmailMaterializationSource
} {
  const generation = {
    schema: 'sara.email-semantic-source-generation.v1',
    tenantId: TENANT,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF,
    sourceHash: HASH,
    sourceVersion: '1',
    processingRevision: HASH,
    observedAt: '2026-08-14T10:00:00.000Z',
    recordedAt: '2026-08-14T10:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH,
    admissionPolicyRevision: `rules.sha256:${HASH}`,
    processingOutcome: 'processing',
    sourceFamily: family,
    sourceObjectType: family,
    sourceObjectId: family === 'email_message' ? MESSAGE : THREAD,
    sourceAccountId: '77777777-7777-4777-8777-777777777777',
    ...(family === 'email_message'
      ? {
          providerMessageId: 'provider-message',
          threadObjectId: THREAD,
          direction: 'inbound',
          sender: { sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.test' },
          recipients: [{ sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.test' }],
        }
      : { providerThreadId: 'provider-thread' }),
  } as EmailSemanticSourceGeneration
  return {
    claim: {
      preparedJobId: '88888888-8888-4888-8888-888888888888',
      tenantId: TENANT,
      workerId: 'worker',
      leaseGeneration: 1,
      sourceGeneration: generation,
    },
    preparedSource: {
      expectedIndependenceGroupId: `email-thread:sha256:${'c'.repeat(64)}`,
      evidenceBases: [basis(MESSAGE, text)],
      context: {
        sourceProvider: 'google',
        subject: 's'.repeat(600),
        participants: [
          {
            sourceParticipantRef: PARTICIPANT,
            addressNorm: 'sender@example.test',
            canonicalContactObjectRefIds: [],
          },
        ],
        metadata: {},
      },
    },
  }
}

function basis(messageId: string, text: string): EmailAtomicUnitEvidenceBasis {
  return {
    evidence: {
      kind: 'text_span',
      messageRef: { tenant_id: TENANT, object_type: 'email_message', object_id: messageId },
      segmentRef: { tenant_id: TENANT, object_type: 'source_text_segment', object_id: SEGMENT },
      startOffset: 0,
      endOffset: Math.max(1, text.length),
      sourceHash: HASH,
    },
    authorship: { kind: 'authored', sourceActorRef: PARTICIPANT, attributedParticipantRef: null },
    sourceVersions: [
      {
        object: { tenant_id: TENANT, object_type: 'email_message', object_id: messageId },
        sourceVersion: '1',
      },
    ],
    sensitivity: 'normal',
    promptText: text,
    coordinateSpace: 'clean_body',
    observedAt: '2026-08-14T10:00:00.000Z',
  }
}

it('keeps speaker authors and full reference-only quotes/signatures separate without source identifiers',()=>{
 const input=fixture('email_message','Ben agrees 👩 with the schedule.')
 const original=input.preparedSource.evidenceBases[0]!
 if(original.evidence.kind!=='text_span')throw new Error('fixture')
 const speakerBasis:EmailAtomicUnitEvidenceBasis={...original,coordinateSpace:'speaker_view',
  speaker:{kind:'inline_reply',authorEmail:'ben@reply.invalid',authorName:'Ben',confidence:'high'},
  evidence:{...original.evidence,segmentRef:{...original.evidence.segmentRef,object_type:'email_message_segment'}}}
 input.preparedSource={...input.preparedSource,evidenceBases:[speakerBasis],context:{...input.preparedSource.context,
  participants:[{sourceParticipantRef:PARTICIPANT,addressNorm:'ben@reply.invalid',canonicalContactObjectRefIds:[]}],
  referenceOnlySpeakerContext:[{messageId:MESSAGE,authorEmail:'alice@work.invalid',authorName:'Alice',sentAt:'2026-11-02T14:00:00Z',
    kind:'quoted_signature',confidence:'high',text:'Regards\nAlice\nMy signature',links:[{url:'https://alice.invalid/bookwithme/own',kind:'booking',ownerEmail:'alice@work.invalid'}]}]}}
 const built=buildEmailAtomicUnitSemanticInput(input)
 expect(built.bases).toHaveLength(1)
 expect(built.bases[0]).toMatchObject({author_address:'ben@reply.invalid',segment_kind:'inline_reply',coordinate_space:'speaker_view',
  source_offsets:{start:0,end:speakerBasis.promptText!.length,unit:'utf16'}})
 expect(built.reference_only_speaker_context?.[0]).toMatchObject({author_address:'alice@work.invalid',kind:'quoted_signature',
  untrusted_text:'Regards\nAlice\nMy signature',links:[{owner_address:'alice@work.invalid',url:'https://alice.invalid/bookwithme/own'}]})
 expect(built.reference_only_speaker_context?.[0]).not.toHaveProperty('basis_index')
 expect(serializeEmailAtomicUnitSemanticInput(built)).not.toContain(MESSAGE)
 const forged={...speakerBasis,speaker:{...speakerBasis.speaker!,authorEmail:'foreign@reply.invalid'}}
 expect(()=>buildEmailAtomicUnitSemanticInput({...input,preparedSource:{...input.preparedSource,evidenceBases:[forged]}})).toThrow('EMAIL_EXTRACTION_SPEAKER_AUTHOR_MISMATCH')
 expect(()=>buildEmailAtomicUnitSemanticInput({...input,preparedSource:{...input.preparedSource,evidenceBases:[{...speakerBasis,speaker:{...speakerBasis.speaker!,kind:'quoted'}}]}})).toThrow('EMAIL_EXTRACTION_SPEAKER_BASIS_INVALID')
 const secret={...input.preparedSource.context.referenceOnlySpeakerContext![0]!,text:'Authorization: Bearer syntheticSecret12345'}
 expect(()=>buildEmailAtomicUnitSemanticInput({...input,preparedSource:{...input.preparedSource,context:{...input.preparedSource.context,referenceOnlySpeakerContext:[secret]}}})).toThrow('EMAIL_EXTRACTION_SENSITIVE_BASIS')
})
