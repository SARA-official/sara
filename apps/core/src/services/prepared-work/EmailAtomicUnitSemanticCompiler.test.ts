import { createHash } from 'node:crypto'
import { EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY } from '../atomic-units/EmailAtomicUnitMaterializationContract'
import { describe, expect, it } from 'vitest'

import {
  deriveEmailThreadIndependenceGroupId,
  type EmailSemanticSourceGeneration,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  compileEmailAtomicUnitSemanticCandidates,
  compileEmailAtomicUnitSemanticProposal,
} from './EmailAtomicUnitSemanticCompiler'
import { EmailAtomicUnitSemanticEnvelopeSchema } from './EmailAtomicUnitSemanticEnvelope'
import { assertSemanticEmailCandidate, resolveEmailSemanticAuthority } from './GovernedEmailAtomicUnitPolicy'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { readWikiAboutSubject, wikiUnitAttribution } from '../semantic-memory/wiki/ObjectWikiAboutSubject'

const TENANT = '11111111-1111-4111-8111-111111111111'
const MESSAGE = '22222222-2222-4222-8222-222222222222'
const THREAD = '33333333-3333-4333-8333-333333333333'
const THREAD_REF = '44444444-4444-4444-8444-444444444444'
const SOURCE_REF = '55555555-5555-4555-8555-555555555555'
const SEGMENT = '66666666-6666-4666-8666-666666666666'
const JOB = '77777777-7777-4777-8777-777777777777'
const ATTEMPT = '88888888-8888-4888-8888-888888888888'
const PARTICIPANT = `email-participant:sha256:${'a'.repeat(64)}`
const HASH = 'b'.repeat(64)
const CONTACT_REF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_CONTACT_REF = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('compileEmailAtomicUnitSemanticCandidates', () => {
  it('keeps a verified source span as plaintext through evidence remapping and redacts secrets', () => {
    const input = fixture('email_message')
    for (const quote of ['Proceed.', 'api_key=fixturecredentialvalue']) {
      const result = compileEmailAtomicUnitSemanticCandidates({ ...input,
        modelEnvelope: { ...envelope(), proposals: [{ ...envelope().proposals[0]!,
          source_span: { start: 0, end: quote.length, quote } }] },
        provider: 'fixture', model: 'fixture', provenance: provenance() })
      expect(result.candidates[0]!.candidate.evidence_refs[0]!.quote)
        .toBe(quote === 'Proceed.' ? quote : 'api_key=[redacted]')
    }
  })

  it.each(['email_message', 'email_thread'] as const)(
    'compiles a subject-only %s fact through the canonical structured field',
    (family) => {
      const input = fixture(family)
      const first = input.preparedSource.evidenceBases[0]!
      const text = 'The release is approved.'
      const result = compileEmailAtomicUnitSemanticCandidates({
        ...input,
        preparedSource: {
          ...input.preparedSource,
          evidenceBases: [
            {
              ...first,
              coordinateSpace: undefined,
              promptText: text,
              evidence: {
                kind: 'message_field',
                messageRef: { tenant_id: TENANT, object_type: 'email_message', object_id: MESSAGE },
                fieldName: 'subject',
                fieldHash: createHash('sha256').update(text).digest('hex'),
                sourceHash: HASH,
              },
            },
          ],
        },
        modelEnvelope: {
          ...envelope(),
          proposals: [{ ...envelope().proposals[0]!, summary: text }],
        },
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        provenance: provenance(),
      })
      expect(result.skippedCodes).toEqual([])
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0]!.candidate.evidence_refs[0]!.locator).toEqual({
        type: 'structured_field',
        field_path: ['subject'],
      })
      expect(result.candidates[0]!.evidence[0]).toMatchObject({
        kind: 'message_field',
        fieldName: 'subject',
        messageRef: { object_id: MESSAGE },
      })
      expect(result.candidates[0]!.candidate.evidence_refs[0]!.quote).toBe(text)
      expect(JSON.stringify(result.candidates[0]!.candidate.evidence_refs)).not.toContain(SEGMENT)
    }
  )

  it('compiles only server-owned message fields and exact clean-body evidence', () => {
    const input = fixture('email_message')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope(),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(1)
    const result = { status: 'candidate' as const, envelope: compiled.candidates[0]! }
    expect(result.envelope.candidate).toMatchObject({
      tenant_id: TENANT,
      meaning: {
        subject: { object_type: 'email_thread', object_id: THREAD },
        label: { key: 'email.confirmed_decision', version: 1 },
        unit_type: 'decision',
        value: { type: 'structured', schema_id: 'decision.v1', fields: { summary: 'Proceed.' } },
      },
      scopes: {
        primary: { class: 'message', ref: { object_type: 'email_message', object_id: MESSAGE } },
      },
      origin: {
        kind: 'model',
        key: 'email.atomic-unit.semantic-extractor',
        prompt_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
      },
      origin_run: provenance().originRun,
      origin_turn: provenance().originTurn,
      terminal_artifact: provenance().terminalArtifact,
      reason_code: 'model_extraction',
      persistence_intent: 'object_scoped',
    })
    expect(result.envelope.candidate.evidence_refs[0]?.locator).toEqual({
      type: 'text_span',
      segment_ref: { tenant_id: TENANT, object_type: 'source_text_segment', object_id: SEGMENT },
      start_offset: 0,
      end_offset: 8,
    })
    expect(result.envelope.subjectResolution).toEqual({
      kind: 'unresolved',
      sourceParticipantRef: PARTICIPANT,
    })
  })

  it('compiles nine distinct supported facts with distinct canonical fingerprints', () => {
    const first = envelope().proposals[0]!
    const modelEnvelope = {
      ...envelope(),
      proposals: Array.from({ length: 9 }, (_, index) => ({
        ...first,
        summary: `Independent decision ${index}`,
      })),
    }
    const result = compileEmailAtomicUnitSemanticCandidates({
      ...fixture('email_message'),
      modelEnvelope,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(result.candidates).toHaveLength(9)
    expect(result.skippedCodes).toEqual([])
    expect(
      new Set(result.candidates.map((candidate) => candidate.candidate.idempotency_key)).size
    ).toBe(9)
  })

  it('uses original source span identity rather than local page index across crash replay', () => {
    const input = fixture('email_message')
    const proposal = {
      ...envelope().proposals[0]!,
      source_span: { start: 0, end: 8, quote: 'Proceed.' },
    }
    const compile = (basisIndex: number, start: number) =>
      compileEmailAtomicUnitSemanticCandidates({
        ...input,
        preparedSource: {
          ...input.preparedSource,
          evidenceBases: [
            input.preparedSource.evidenceBases[0]!,
            input.preparedSource.evidenceBases[0]!,
          ],
        },
        modelEnvelope: {
          ...envelope(),
          proposals: [
            {
              ...proposal,
              basis_index: basisIndex,
              source_span: { ...proposal.source_span, start },
            },
          ],
        },
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        provenance: provenance(),
      }).candidates[0]!.candidate
    const first = compile(0, 0)
    expect(compile(1, 0).idempotency_key).toBe(first.idempotency_key)
    expect(compile(1, 1).idempotency_key).not.toBe(first.idempotency_key)
  })

  it('retains two distinct facts sharing one source span and registered label', () => {
    const input = fixture('email_message')
    const proposals = ['The release is approved.', 'The launch date is approved.'].map(
      (summary) => ({
        ...envelope().proposals[0]!,
        summary,
        source_span: { start: 0, end: 8, quote: 'Proceed.' },
      })
    )
    const result = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: { ...envelope(), proposals },
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(result.candidates).toHaveLength(2)
    expect(
      new Set(result.candidates.map((candidate) => candidate.candidate.idempotency_key)).size
    ).toBe(2)
    expect(result.candidates[0]!.candidate.meaning).not.toEqual(
      result.candidates[1]!.candidate.meaning
    )
  })

  it('assigns thread scope while retaining message-level evidence', () => {
    const input = fixture('email_thread')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope(),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates[0]).toMatchObject({
      candidate: { scopes: { primary: { class: 'thread', ref: { object_id: THREAD } } } },
      evidence: [{ kind: 'text_span', messageRef: { object_id: MESSAGE } }],
    })
  })

  it('compiles person knowledge with an author about-subject alongside the work state', () => {
    const input = fixture('email_message')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope(contactProposal()),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(2)
    expect(compiled.skippedCodes).toHaveLength(0)
    expect(compiled.candidates[1]?.candidate).toMatchObject({
      meaning: {
        subject: { object_type: 'email_thread', object_id: THREAD },
        label: { key: 'person.attribute', version: 1 },
        unit_type: 'fact',
        value: { type: 'string', value: "Nora' cat is called Minka." },
        qualifiers: {
          schema_id: 'person_subject.v1',
          schema_version: 1,
          fields: { binding: 'author', subject_name: 'sender@example.test' },
        },
      },
      scopes: { primary: { class: 'message' } },
    })
    expect(compiled.candidates[1]?.subjectResolution).toEqual({
      kind: 'unresolved',
      sourceParticipantRef: PARTICIPANT,
    })
  })

  it('binds thread-selected person knowledge without a participant resolution', () => {
    const input = fixture('email_message')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope({
        ...contactProposal(),
        summary: "Nora' colleague Anna founded a bakery.",
        subject_selection: { kind: 'thread', subject_name: 'Anna Berger' },
      }),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(2)
    expect(compiled.candidates[1]?.subjectResolution).toBeNull()
    expect(compiled.candidates[1]?.candidate.meaning.subject).toMatchObject({
      object_type: 'email_thread',
      object_id: THREAD,
    })
    // The named non-participant travels as a marker, never as a contact: no ref, just the name
    // the model returned.
    expect(compiled.candidates[1]?.candidate.meaning.qualifiers).toEqual({
      schema_id: 'person_subject.v1',
      schema_version: 1,
      fields: { binding: 'named_unbound', subject_name: 'Anna Berger' },
    })
  })

  it('marks a plausible selection with the canonical contact ref of that participant', () => {
    const input = fixture('email_message')
    const preparedSource = {
      ...input.preparedSource,
      context: {
        ...input.preparedSource.context,
        participants: [
          {
            ...input.preparedSource.context.participants[0]!,
            canonicalContactObjectRefIds: [CONTACT_REF],
          },
        ],
      },
    }
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      preparedSource,
      modelEnvelope: envelope({
        ...contactProposal(),
        subject_selection: { kind: 'plausible', candidate_indexes: [0] },
      }),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates[1]?.candidate.meaning.qualifiers).toEqual({
      schema_id: 'person_subject.v1',
      schema_version: 1,
      fields: {
        binding: 'participant',
        subject_object_ref_id: CONTACT_REF,
        subject_name: 'sender@example.test',
      },
    })
  })

  it('states no contact ref when the participant matches more than one contact', () => {
    const input = fixture('email_message')
    const preparedSource = {
      ...input.preparedSource,
      context: {
        ...input.preparedSource.context,
        participants: [
          {
            ...input.preparedSource.context.participants[0]!,
            canonicalContactObjectRefIds: [CONTACT_REF, OTHER_CONTACT_REF],
          },
        ],
      },
    }
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      preparedSource,
      modelEnvelope: envelope(contactProposal()),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates[1]?.candidate.meaning.qualifiers).toEqual({
      schema_id: 'person_subject.v1',
      schema_version: 1,
      fields: { binding: 'author', subject_name: 'sender@example.test' },
    })
  })

  it('links both proven about-subjects while preserving thread storage and contact-page attribution', () => {
    const input = fixture('email_message')
    if (input.claim.sourceGeneration.sourceFamily !== 'email_message') throw new Error('message fixture expected')
    const recipientRef = `email-participant:sha256:${'c'.repeat(64)}`
    const claim = {
      ...input.claim,
      sourceGeneration: {
        ...input.claim.sourceGeneration,
        recipients: [{ sourceParticipantRef: recipientRef, addressNorm: 'recipient@example.test' }],
      },
    }
    const preparedSource = {
      ...input.preparedSource,
      context: {
        ...input.preparedSource.context,
        participants: [
          { ...input.preparedSource.context.participants[0]!, canonicalContactObjectRefIds: [CONTACT_REF] },
          { sourceParticipantRef: recipientRef,
            addressNorm: 'recipient@example.test', canonicalContactObjectRefIds: [OTHER_CONTACT_REF] },
        ],
      },
    }
    const modelEnvelope = EmailAtomicUnitSemanticEnvelopeSchema.parse({
      abstain: false, abstention_reason: null,
      proposals: [
        contactProposal(),
        { ...contactProposal(), summary: 'The recipient has a dog.',
          subject_selection: { kind: 'plausible', candidate_indexes: [1] } },
      ],
    })
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      claim, preparedSource, modelEnvelope, provider: 'deepseek', model: 'deepseek-v4-flash', provenance: provenance(),
    })
    expect(compiled.skippedCodes).toEqual([])
    expect(compiled.candidates).toHaveLength(2)
    for (const candidate of compiled.candidates) {
      expect(candidate.candidate.meaning.subject).toMatchObject({ object_type: 'email_thread', object_id: THREAD })
      expect(candidate.candidate.scopes.additional).toEqual([])
      expect(candidate.subjectResolution?.kind).toBe('unresolved')
    }
    const units = compiled.candidates.map(candidate => ({
      label_key: candidate.candidate.meaning.label.key,
      about_subject: readWikiAboutSubject(candidate.candidate.meaning.qualifiers),
    }))
    const page = (object_ref_id: string) => ({ object_ref_id, addresses: new Set<string>() })
    expect(units.map(unit => wikiUnitAttribution(unit, page(CONTACT_REF)))).toEqual(['subject', 'other'])
    expect(units.map(unit => wikiUnitAttribution(unit, page(OTHER_CONTACT_REF)))).toEqual(['other', 'subject'])
  })

  it('leaves work-state qualifiers untouched by the about-subject marker', () => {
    const input = fixture('email_message')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope(),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates[0]?.candidate.meaning.qualifiers).toEqual({
      schema_id: 'empty.v1',
      schema_version: 1,
      fields: {},
    })
  })

  it('keeps a non-literal company hint unbound with a valid typed limitation', () => {
    const input = fixture('email_message')
    const modelEnvelope = envelope()
    modelEnvelope.proposals[0]!.subject_selection = { kind: 'company', subject_name: 'Unbelegte GmbH' }
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input, modelEnvelope, provider: 'qwen', model: 'qwen3.8-flash', provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(1)
    expect(compiled.candidates[0]?.candidate.meaning.subject)
      .toEqual({ tenant_id: TENANT, object_type: 'email_thread', object_id: THREAD })
    expect(compiled.candidates[0]?.candidate.limitations)
      .toEqual([{ code: 'identity_ambiguous', detail: expect.any(String) }])
    expect(compiled.candidates[0]?.companySubjectResolution).toBeUndefined()
  })

  it('compiles a resolved whole-day validity window as Vienna day bounds', () => {
    const input = fixture('email_message')
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope: envelope({
        basis_index: 0,
        category: 'constraint',
        label_key: 'email.stated_constraint',
        summary: 'Am Montag, 16.03., nur vormittags erreichbar.',
        attribution: 'sender_explicit',
        subject_selection: { kind: 'unresolved' },
        confidence: 0.8,
        valid_from: '2026-03-16',
        valid_until: '2026-03-16',
      }),
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(2)
    // 16.03.2026 is CET (+1): the Vienna day runs 15.03 23:00Z .. 16.03 22:59:59.999Z.
    expect(compiled.candidates[1]?.candidate.meaning.valid_time).toEqual({
      from: '2026-03-15T23:00:00.000Z',
      until: '2026-03-16T22:59:59.999Z',
    })
    // An untimed proposal carries no window at all.
    expect(compiled.candidates[0]?.candidate.meaning.valid_time).toBeUndefined()
  })

  it.each([true, false])('materializes a supported assertion with date uncertainty %s', (dateUncertain) => {
    const input = fixture('email_message')
    const result = compileEmailAtomicUnitSemanticProposal({
      ...input,
      proposal: { ...envelope().proposals[0]!, valid_from: '2026-12-14', dateUncertain },
      provider: 'fixture',
      model: 'fixture',
      provenance: provenance(),
    })
    expect(result.status).toBe('candidate')
    if (result.status !== 'candidate') throw new Error('Expected compiled assertion')
    const { candidate } = result.envelope
    expect(candidate.meaning.valid_time).toEqual({ from: '2026-12-13T23:00:00.000Z' })
    expect(() => assertSemanticEmailCandidate(input.claim, result.envelope, candidate)).not.toThrow()

    expect(resolveEmailSemanticAuthority({
      labelKey: candidate.meaning.label.key,
      labelSchemaVersion: candidate.meaning.label.version,
      supportProposal: candidate.proposed_support,
      limitations: { schema: 'sara.atomic-unit.candidate-limitations.v1', items: candidate.limitations },
    })).toMatchObject({
      activation: 'activate',
      confirmationState: dateUncertain ? 'unreviewed' : 'system_confirmed',
      supportState: 'supported',
      limitations: dateUncertain ? ['date_uncertain'] : [],
    })
  })

  it('skips an ineligible proposal without discarding its siblings', () => {
    const input = fixture('email_message')
    const modelEnvelope = envelope(contactProposal())
    modelEnvelope.proposals[0]!.attribution = 'quoted'
    const compiled = compileEmailAtomicUnitSemanticCandidates({
      ...input,
      modelEnvelope,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      provenance: provenance(),
    })
    expect(compiled.candidates).toHaveLength(1)
    expect(compiled.candidates[0]?.candidate.meaning.label.key).toBe('person.attribute')
    expect(compiled.skippedCodes).toEqual(['EMAIL_EXTRACTION_QUOTED_ATTRIBUTION'])
  })

  it.each([
    ['quoted', 'EMAIL_EXTRACTION_QUOTED_ATTRIBUTION'],
    ['forwarded', 'EMAIL_EXTRACTION_FORWARDED_ATTRIBUTION'],
    ['signature_or_footer', 'EMAIL_EXTRACTION_BOILERPLATE_ATTRIBUTION'],
    ['third_party', 'EMAIL_EXTRACTION_THIRD_PARTY_ATTRIBUTION'],
    ['ambiguous', 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS'],
  ] as const)('abstains on %s attribution', (attribution, code) => {
    const input = fixture('email_message')
    const modelEnvelope = envelope()
    modelEnvelope.proposals[0]!.attribution = attribution
    expect(
      compileEmailAtomicUnitSemanticProposal({
        ...input,
        proposal: modelEnvelope.proposals[0]!,
        provider: 'p',
        model: 'm',
        provenance: provenance(),
      })
    ).toEqual({ status: 'abstained', code })
  })
})

function envelope(...extraProposals: Record<string, unknown>[]) {
  return EmailAtomicUnitSemanticEnvelopeSchema.parse({
    abstain: false,
    abstention_reason: null,
    proposals: [
      {
        basis_index: 0,
        category: 'decision',
        label_key: 'email.confirmed_decision',
        summary: 'Proceed.',
        attribution: 'sender_explicit',
        subject_selection: { kind: 'unresolved' },
        confidence: 0.9,
      },
      ...extraProposals,
    ],
  })
}

function contactProposal(): Record<string, unknown> {
  return {
    basis_index: 0,
    category: 'person_attribute',
    label_key: 'person.attribute',
    summary: "Nora' cat is called Minka.",
    attribution: 'sender_explicit',
    subject_selection: { kind: 'unresolved' },
    confidence: 0.85,
  }
}

function provenance() {
  return {
    originRun: { tenant_id: TENANT, object_type: 'tool_artifact' as const, object_id: JOB },
    originTurn: { tenant_id: TENANT, object_type: 'tool_artifact' as const, object_id: ATTEMPT },
    terminalArtifact: {
      tenant_id: TENANT,
      object_type: 'tool_artifact' as const,
      object_id: ATTEMPT,
    },
  }
}

function fixture(family: 'email_message' | 'email_thread'): {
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
    sourceAccountId: '99999999-9999-4999-8999-999999999999',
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
  const messageRef = {
    tenant_id: TENANT,
    object_type: 'email_message' as const,
    object_id: MESSAGE,
  }
  return {
    claim: {
      preparedJobId: JOB,
      tenantId: TENANT,
      workerId: 'worker',
      leaseGeneration: 1,
      sourceGeneration: generation,
    },
    preparedSource: {
      expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
        tenantId: TENANT,
        threadObjectRefId: THREAD_REF,
      }),
      evidenceBases: [
        {
          evidence: {
            kind: 'text_span',
            messageRef,
            segmentRef: {
              tenant_id: TENANT,
              object_type: 'source_text_segment',
              object_id: SEGMENT,
            },
            startOffset: 0,
            endOffset: 8,
            sourceHash: HASH,
          },
          authorship: {
            kind: 'authored',
            sourceActorRef: PARTICIPANT,
            attributedParticipantRef: null,
          },
          sourceVersions: [{ object: messageRef, sourceVersion: '1' }],
          sensitivity: 'normal',
          promptText: 'Proceed.',
          coordinateSpace: 'clean_body',
          observedAt: '2026-08-14T10:00:00.000Z',
        },
      ],
      context: {
        sourceProvider: 'google',
        subject: 'Subject',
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
