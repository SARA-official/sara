import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import type { AtomicUnitRegistryResolution } from '../atomic-units/AtomicUnitReconciler'
import type { AtomicUnitCandidateRecord } from '../atomic-units/AtomicUnitStore'
import {
  AtomicUnitCandidateV1Schema,
  type AtomicUnitCandidateV1,
  type TypedValue,
} from '../atomic-units/AtomicUnitTypes'
import {
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  EmailExtractionCandidateSchema,
  EmailSemanticSourceGenerationSchema,
  type EmailExtractionCandidate,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY } from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  createEmailSemanticRegistryResolution,
  EMAIL_SEMANTIC_LABEL_KEYS,
  EMAIL_SEMANTIC_PRODUCER_KEY,
  resolveEmailSemanticAuthority,
  validateEmailSemanticAtCommit,
  validateGovernedEmailSemanticContract,
} from './GovernedEmailAtomicUnitPolicy'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const JOB_ID = '22222222-2222-4222-8222-222222222222'
const SOURCE_REF_ID = '33333333-3333-4333-8333-333333333333'
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const THREAD_REF_ID = '66666666-6666-4666-8666-666666666666'
const SEGMENT_ID = '77777777-7777-4777-8777-777777777777'
const RUN_ID = '88888888-8888-4888-8888-888888888888'
const TURN_ID = '99999999-9999-4999-8999-999999999999'
const ARTIFACT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const HASH = 'b'.repeat(64)
const POLICY_HASH = 'c'.repeat(64)
const PARTICIPANT = deriveEmailSourceParticipantRef({
  tenantId: TENANT_ID,
  sourceProvider: 'fixture',
  externalParticipantKey: 'sender@example.test',
})

const LABEL_CASES = [
  ['email.confirmed_decision', 'decision', decisionValue()],
  ['email.commitment', 'commitment', commitmentValue()],
  ['email.requirement', 'requirement', stringValue()],
  ['email.stated_constraint', 'constraint', stringValue()],
  ['email.open_question', 'open_question', stringValue()],
  ['email.pending_action', 'next_action', stringValue()],
  ['email.risk_or_blocker', 'risk', stringValue()],
  ['email.correction', 'correction', stringValue()],
] as const

describe('governed email Atomic Unit semantic policy', () => {
  it.each(['email_message', 'email_thread'] as const)(
    'accepts exact subject evidence for %s without a fabricated body span',
    (family) => {
      expect(validateGovernedEmailSemanticContract(subjectFixture(family))).toEqual({ ok: true })
    }
  )

  it.each(['fieldName', 'fieldHash', 'messageRef', 'tenant', 'locator'] as const)(
    'rejects forged subject %s evidence',
    (pole) => {
      const input = subjectFixture('email_message')
      const evidence = input.envelope.evidence[0] as unknown as {
        fieldName: string
        fieldHash: string
        messageRef: { object_id: string; tenant_id: string }
      }
      if (pole === 'fieldName') evidence.fieldName = 'body_clean_text'
      if (pole === 'fieldHash') evidence.fieldHash = 'f'.repeat(64)
      if (pole === 'messageRef') evidence.messageRef.object_id = RUN_ID
      if (pole === 'tenant') evidence.messageRef.tenant_id = RUN_ID
      if (pole === 'locator')
        input.candidate.evidence_refs[0]!.locator = {
          type: 'structured_field',
          field_path: ['body_clean_text'],
        }
      expect(validateGovernedEmailSemanticContract(input)).toMatchObject({ ok: false })
    }
  )

  it('keeps the semantic allowlist identical to the eight registered extraction labels', () => {
    expect(EMAIL_SEMANTIC_LABEL_KEYS).toEqual(LABEL_CASES.map(([label]) => label))
  })

  it.each(LABEL_CASES)('accepts mapped clean-body evidence for %s', (label, unit, value) => {
    expect(
      validateGovernedEmailSemanticContract(fixture('email_message', label, unit, value))
    ).toEqual({ ok: true })
  })

  it('accepts the thread family with its exact prompt and thread scope', () => {
    expect(validateGovernedEmailSemanticContract(fixture('email_thread'))).toEqual({ ok: true })
  })

  it.each([
    [
      'raw body basis',
      (input: Fixture) => {
        const basis = input.preparedSource.evidenceBases[0] as unknown as {
          coordinateSpace: string
        }
        basis.coordinateSpace = 'raw_body'
      },
    ],
    [
      'quoted authorship',
      (input: Fixture) => {
        input.envelope.authorship = {
          kind: 'quoted',
          sourceActorRef: PARTICIPANT,
          attributedParticipantRef: PARTICIPANT,
        }
      },
    ],
    [
      'wrong producer',
      (input: Fixture) => {
        input.candidate.origin.key = 'email.invented'
      },
    ],
    [
      'wrong prompt',
      (input: Fixture) => {
        input.candidate.origin.prompt_version = 'wrong.v1'
      },
    ],
    [
      'missing terminal provenance',
      (input: Fixture) => {
        input.candidate.terminal_artifact = undefined
      },
    ],
    [
      'wrong confidence',
      (input: Fixture) => {
        input.candidate.confidence = { kind: 'heuristic' }
      },
    ],
    [
      'wrong reason',
      (input: Fixture) => {
        input.candidate.reason_code = 'deterministic_extraction'
      },
    ],
    [
      'wrong persistence',
      (input: Fixture) => {
        input.candidate.persistence_intent = 'thread_scoped'
      },
    ],
    [
      'contradiction',
      (input: Fixture) =>
        input.candidate.contradiction_refs.push(input.candidate.evidence_refs[0]!),
    ],
    [
      'unsupported limitation',
      (input: Fixture) => input.candidate.limitations.push({ code: 'policy_restricted' }),
    ],
  ] as const)('fails closed for %s', (_name, mutate) => {
    const input = fixture('email_message')
    mutate(input)
    expect(validateGovernedEmailSemanticContract(input)).toMatchObject({ ok: false })
  })

  it('requires deterministic or confirmed Contact resolution', () => {
    const input = fixture('email_message')
    input.candidate.meaning.subject = {
      tenant_id: TENANT_ID,
      object_type: 'contact',
      object_id: ARTIFACT_ID,
    }
    input.envelope.subjectResolution = {
      kind: 'deterministic',
      contactId: ARTIFACT_ID,
    }
    expect(validateGovernedEmailSemanticContract(input)).toEqual({ ok: true })
    input.envelope.subjectResolution = { kind: 'unresolved', sourceParticipantRef: PARTICIPANT }
    expect(validateGovernedEmailSemanticContract(input)).toMatchObject({ ok: false })
  })

  it('accepts person knowledge on the thread fallback and on a resolved Contact subject', () => {
    const threadBound = fixture('email_message')
    threadBound.candidate.meaning.label = { key: 'person.attribute', version: 1 }
    threadBound.candidate.meaning.unit_type = 'fact'
    threadBound.candidate.meaning.value = stringValue()
    expect(validateGovernedEmailSemanticContract(threadBound)).toEqual({ ok: true })

    const contactBound = fixture('email_message')
    contactBound.candidate.meaning.label = { key: 'person.biography_event', version: 1 }
    contactBound.candidate.meaning.unit_type = 'observation'
    contactBound.candidate.meaning.value = stringValue()
    contactBound.candidate.meaning.subject = {
      tenant_id: TENANT_ID,
      object_type: 'contact',
      object_id: ARTIFACT_ID,
    }
    contactBound.envelope.subjectResolution = { kind: 'deterministic', contactId: ARTIFACT_ID }
    expect(validateGovernedEmailSemanticContract(contactBound)).toEqual({ ok: true })
  })

  it('fails closed on person knowledge with a mismatched qualifier schema', () => {
    // Issue 0805 class: the producer and the registry must agree on the qualifier schema.
    const input = fixture('email_message')
    input.candidate.meaning.label = { key: 'person.attribute', version: 1 }
    input.candidate.meaning.unit_type = 'fact'
    input.candidate.meaning.value = stringValue()
    input.candidate.meaning.qualifiers = { schema_id: 'action.v1', schema_version: 1, fields: {} }
    expect(validateGovernedEmailSemanticContract(input)).toMatchObject({ ok: false })
  })

  it('resolves multi-current and historical registry cells without strict winners', async () => {
    const multi = recordFixture('email.requirement')
    const historical = recordFixture('email.confirmed_decision')
    const fingerprints = fingerprintFixture()
    await expect(createEmailSemanticRegistryResolution(fingerprints, multi)).resolves.toMatchObject(
      {
        cardinality: 'multi_current',
        cardinalityKey: 'value:{"type":"string","value":"A bounded statement"}',
        authorityPolicyVersion: 'email-semantic-v1@1',
        retentionClass: 'thread_session',
      }
    )
    await expect(
      createEmailSemanticRegistryResolution(fingerprints, historical)
    ).resolves.toMatchObject({
      cardinality: 'historical_event',
      cardinalityKey: undefined,
    })
    expect(resolveEmailSemanticAuthority(multi)).toMatchObject({
      headAction: 'select',
      strictWinner: false,
      authorityClass: 'source_explicit',
      confirmationState: 'system_confirmed',
      confidenceKind: 'model_self_assessment',
    })
    expect(resolveEmailSemanticAuthority(historical)).toMatchObject({
      headAction: 'historical_only',
      strictWinner: false,
    })
  })

  it('bounds a long-value cardinality key with a deterministic hash', async () => {
    // The AU4 read schema caps stored cardinality keys, so an unbounded raw
    // value made the surrounding scope unreadable. Long values must hash; short keys stay raw.
    const record = recordFixture('email.requirement')
    const long = { ...record, value: { type: 'string', value: 'x'.repeat(400) } }
    const resolution = await createEmailSemanticRegistryResolution(fingerprintFixture(), long)
    expect(resolution.cardinalityKey).toMatch(/^value:sha256:[0-9a-f]{64}$/)
    expect(resolution.cardinalityKey!.length).toBeLessThanOrEqual(300)
  })

  it('revalidates the exact semantic producer, terminal fence and text evidence at commit', () => {
    const record = recordFixture('email.requirement')
    const registry: AtomicUnitRegistryResolution = {
      labelMajorVersion: 1,
      cardinality: 'multi_current' as const,
      cardinalityKey: 'value',
      targetHeadKeyHash: 'd'.repeat(64),
      projectionDependencyKeyHashes: ['e'.repeat(64)],
      authorityPolicyVersion: 'email-semantic-v1@1',
      labelPolicyVersion: 'atomic-label-registry@1:email.requirement@1',
      retentionClass: 'thread_session',
      sensitivity: 'normal' as const,
    }
    expect(validateEmailSemanticAtCommit(record, registry)).toMatchObject({ eligible: true })
    expect(
      validateEmailSemanticAtCommit(
        { ...record, originFence: { ...record.originFence, originRunId: TURN_ID } },
        registry
      )
    ).toMatchObject({ eligible: false, reasonCode: 'EMAIL_SEMANTIC_CONTRACT_STALE' })
  })
})

type Family = 'email_message' | 'email_thread'
type Label = (typeof LABEL_CASES)[number][0]
type Fixture = {
  claim: PreparedAtomicUnitEmailMaterializationClaim
  envelope: EmailExtractionCandidate
  preparedSource: PreparedEmailMaterializationSource
  candidate: AtomicUnitCandidateV1
}

function fixture(
  family: Family = 'email_message',
  label: Label = 'email.requirement',
  unit = LABEL_CASES.find(([candidate]) => candidate === label)![1],
  value: TypedValue = LABEL_CASES.find(([candidate]) => candidate === label)![2]
): Fixture {
  const sourceGeneration = EmailSemanticSourceGenerationSchema.parse(
    family === 'email_message'
      ? {
          ...generationBase(),
          sourceFamily: family,
          sourceObjectType: family,
          sourceObjectId: MESSAGE_ID,
          sourceAccountId: ARTIFACT_ID,
          providerMessageId: 'provider-message-1',
          threadObjectId: THREAD_ID,
          direction: 'inbound',
          sender: { sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.test' },
          recipients: [{ sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.test' }],
        }
      : {
          ...generationBase(),
          sourceFamily: family,
          sourceObjectType: family,
          sourceObjectId: THREAD_ID,
          sourceAccountId: ARTIFACT_ID,
          providerThreadId: 'provider-thread-1',
        }
  )
  const prompt = EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[family]
  const messageRef = {
    tenant_id: TENANT_ID,
    object_type: 'email_message' as const,
    object_id: MESSAGE_ID,
  }
  const segmentRef = {
    tenant_id: TENANT_ID,
    object_type: 'source_text_segment' as const,
    object_id: SEGMENT_ID,
  }
  const evidence = {
    kind: 'text_span' as const,
    messageRef,
    segmentRef,
    startOffset: 0,
    endOffset: 12,
    sourceHash: HASH,
  }
  const candidate = AtomicUnitCandidateV1Schema.parse({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: { tenant_id: TENANT_ID, object_type: 'email_thread', object_id: THREAD_ID },
      label: { key: label, version: 1 },
      unit_type: unit,
      value,
      // `email.pending_action` carries the sibling-convention `action.v1` qualifier set (what
      // the compiler emits); every other email label uses the empty set.
      qualifiers:
        label === 'email.pending_action'
          ? { schema_id: 'action.v1', schema_version: 1, fields: {} }
          : { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-08-14T10:00:00.000Z',
    },
    scopes: {
      primary: {
        class: family === 'email_message' ? 'message' : 'thread',
        ref: {
          tenant_id: TENANT_ID,
          object_type: family,
          object_id: family === 'email_message' ? MESSAGE_ID : THREAD_ID,
        },
      },
      additional: [],
    },
    source_refs: [
      {
        object: messageRef,
        source_version: '1',
        source_hash: HASH,
        locator: { type: 'whole_object' },
        role: 'contextual',
        observed_at: '2026-08-14T10:00:00.000Z',
        visibility_scope: 'tenant',
        sensitivity: 'normal',
        trust_tier: 'connected_provider',
        allowed_use: ['candidate_generation', 'audit'],
      },
    ],
    evidence_refs: [
      {
        object: messageRef,
        source_version: '1',
        source_hash: HASH,
        locator: { type: 'text_span', segment_ref: segmentRef, start_offset: 0, end_offset: 12 },
        role: 'supporting',
        observed_at: '2026-08-14T10:00:00.000Z',
        visibility_scope: 'tenant',
        sensitivity: 'normal',
        trust_tier: 'connected_provider',
        allowed_use: ['candidate_generation', 'audit'],
      },
    ],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment' },
    persistence_intent: 'object_scoped',
    origin: {
      kind: 'model',
      key: EMAIL_SEMANTIC_PRODUCER_KEY,
      version: prompt,
      model_provider: 'fixture-provider',
      model_name: 'fixture-model',
      prompt_version: prompt,
    },
    origin_run: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: RUN_ID },
    origin_turn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: TURN_ID },
    terminal_artifact: {
      tenant_id: TENANT_ID,
      object_type: 'tool_artifact',
      object_id: ARTIFACT_ID,
    },
    semantic_fingerprint: '0'.repeat(64),
    idempotency_key: 'email-semantic:fixture',
    reason_code: 'model_extraction',
    limitations: [],
  })
  const envelope = EmailExtractionCandidateSchema.parse({
    schema: 'sara.email-extraction-candidate.v1',
    candidate,
    sourceGeneration,
    evidence: [evidence],
    authorship: {
      kind: 'authored',
      sourceActorRef: PARTICIPANT,
      attributedParticipantRef: null,
    },
    subjectResolution: null,
    independenceGroupId: deriveEmailThreadIndependenceGroupId({
      tenantId: TENANT_ID,
      threadObjectRefId: THREAD_REF_ID,
    }),
    admissionPolicyRevision: sourceGeneration.admissionPolicyRevision,
    admissionPolicyHash: sourceGeneration.admissionPolicyHash,
  })
  const claim: PreparedAtomicUnitEmailMaterializationClaim = {
    preparedJobId: JOB_ID,
    tenantId: TENANT_ID,
    workerId: 'worker-1',
    leaseGeneration: 1,
    sourceGeneration,
  }
  const preparedSource = {
    expectedIndependenceGroupId: envelope.independenceGroupId,
    evidenceBases: [
      {
        evidence,
        authorship: envelope.authorship,
        sourceVersions: [{ object: messageRef, sourceVersion: '1' }],
        sensitivity: 'normal',
        coordinateSpace: 'clean_body',
        observedAt: '2026-08-14T10:00:00.000Z',
      },
    ],
    context: {
      sourceProvider: 'fixture',
      participants: [
        {
          sourceParticipantRef: PARTICIPANT,
          addressNorm: 'sender@example.test',
          canonicalContactObjectRefIds: [],
        },
      ],
      metadata: {},
    },
  } satisfies PreparedEmailMaterializationSource
  return { claim, envelope, preparedSource, candidate }
}

function generationBase() {
  return {
    schema: 'sara.email-semantic-source-generation.v1',
    tenantId: TENANT_ID,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF_ID,
    sourceHash: HASH,
    sourceVersion: '1',
    processingRevision: HASH,
    observedAt: '2026-08-14T10:00:00.000Z',
    recordedAt: '2026-08-14T10:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: POLICY_HASH,
    admissionPolicyRevision: `rules.sha256:${POLICY_HASH}`,
    processingOutcome: 'processing',
  }
}

function recordFixture(label: 'email.requirement' | 'email.confirmed_decision') {
  const historical = label === 'email.confirmed_decision'
  return {
    tenantId: TENANT_ID,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    semanticFingerprint: 'f'.repeat(64),
    subject: { objectRefId: THREAD_REF_ID, objectType: 'email_thread', objectId: THREAD_ID },
    primaryScope: { objectRefId: SOURCE_REF_ID, objectType: 'email_message', objectId: MESSAGE_ID },
    labelKey: label,
    labelSchemaVersion: 1,
    value: historical ? decisionValue() : stringValue(),
    extractorKind: 'model',
    extractorVersion: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
    modelProvider: 'fixture-provider',
    modelName: 'fixture-model',
    promptVersion: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
    originRunId: RUN_ID,
    originTurnId: TURN_ID,
    terminalArtifact: {
      objectRefId: ARTIFACT_ID,
      objectType: 'tool_artifact',
      objectId: ARTIFACT_ID,
    },
    originFence: { originRunId: RUN_ID, terminalArtifactId: ARTIFACT_ID },
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'model_extraction',
    supportProposal: 'supported',
    sources: [
      {
        object: { objectRefId: SOURCE_REF_ID, objectType: 'email_message', objectId: MESSAGE_ID },
        role: 'derivation',
      },
    ],
    evidence: [
      {
        object: { objectRefId: SOURCE_REF_ID, objectType: 'email_message', objectId: MESSAGE_ID },
        locatorType: 'text_span',
        role: 'supporting',
      },
    ],
    limitations: { schema: 'sara.atomic-unit.candidate-limitations.v1', items: [] },
    inheritedPolicy: {
      schema: 'sara.email-atomic-unit-materialization-policy.v1',
      source_family: 'email_message',
      producer_key: EMAIL_SEMANTIC_PRODUCER_KEY,
      producer_version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
      extraction_confidence: { kind: 'model_self_assessment' },
    },
  } as unknown as AtomicUnitCandidateRecord
}

function fingerprintFixture() {
  return {
    headKey: async () => ({ value: 'd'.repeat(64) }),
    cardinalityKeyHash: async () => ({ value: 'e'.repeat(64) }),
  } as unknown as Parameters<typeof createEmailSemanticRegistryResolution>[0]
}

function stringValue(): TypedValue {
  return { type: 'string', value: 'A bounded statement' }
}

function decisionValue(): TypedValue {
  return { type: 'structured', schema_id: 'decision.v1', fields: { summary: 'Approved' } }
}

function commitmentValue(): TypedValue {
  return { type: 'structured', schema_id: 'commitment.v1', fields: { action: 'Deliver' } }
}

function subjectFixture(family: 'email_message' | 'email_thread'): Fixture {
  const input = fixture(family)
  const first = input.preparedSource.evidenceBases[0]!
  if (first.evidence.kind !== 'text_span') throw new Error('fixture')
  const text = 'Release approved.'
  const field = {
    kind: 'message_field' as const,
    messageRef: first.evidence.messageRef,
    fieldName: 'subject' as const,
    fieldHash: createHash('sha256').update(text).digest('hex'),
    sourceHash: HASH,
  }
  input.candidate = AtomicUnitCandidateV1Schema.parse({
    ...input.candidate,
    evidence_refs: input.candidate.evidence_refs.map((ref) => ({
      ...ref,
      locator: { type: 'structured_field', field_path: ['subject'] },
    })),
  })
  input.envelope = EmailExtractionCandidateSchema.parse({
    ...input.envelope,
    candidate: input.candidate,
    evidence: [structuredClone(field)],
  })
  input.preparedSource = {
    ...input.preparedSource,
    evidenceBases: [{ ...first, evidence: field, coordinateSpace: undefined, promptText: text }],
  }
  return input
}

it('governs new speaker spans without relaxing legacy raw-coordinate and quote bans',()=>{
 const input=fixture('email_message')
 const basis=input.preparedSource.evidenceBases[0]!
 if(basis.evidence.kind!=='text_span')throw new Error('fixture')
 const evidence={...basis.evidence,segmentRef:{...basis.evidence.segmentRef,object_type:'email_message_segment' as const}}
 const actor=deriveEmailSourceParticipantRef({tenantId:TENANT_ID,sourceProvider:'fixture',externalParticipantKey:'ben@reply.invalid'})
 const authored={kind:'authored' as const,sourceActorRef:actor,attributedParticipantRef:null}
 const trusted={...basis,evidence,authorship:authored,coordinateSpace:'speaker_view' as const,promptText:'Hello source',
  speaker:{kind:'own_text' as const,authorEmail:'ben@reply.invalid',authorName:'Ben',confidence:'high' as const}}
 input.preparedSource={...input.preparedSource,evidenceBases:[trusted],context:{...input.preparedSource.context,
  participants:[{sourceParticipantRef:actor,addressNorm:'ben@reply.invalid',canonicalContactObjectRefIds:[]}]}}
 input.envelope.authorship=authored
 if(input.envelope.sourceGeneration.sourceFamily==='email_message')input.envelope.sourceGeneration.sender={sourceParticipantRef:actor,addressNorm:'ben@reply.invalid'}
 input.envelope.evidence=[evidence]
 const locator=input.candidate.evidence_refs[0].locator
 if(locator.type!=='text_span')throw new Error('fixture')
 locator.segment_ref={...locator.segment_ref,object_type:'email_message_segment'}
 expect(validateGovernedEmailSemanticContract(input)).toEqual({ok:true})
 input.preparedSource={...input.preparedSource,evidenceBases:[{...trusted,speaker:{...trusted.speaker,authorEmail:'foreign@reply.invalid'}}]}
 expect(validateGovernedEmailSemanticContract(input)).toEqual({ok:false,reason:'EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH'})
 for(const speaker of [{...trusted.speaker,kind:'quoted' as const},{...trusted.speaker,kind:'signature' as const},{...trusted.speaker,confidence:'low' as const}]){
  input.preparedSource={...input.preparedSource,evidenceBases:[{...trusted,speaker}]}
  expect(validateGovernedEmailSemanticContract(input)).toEqual({ok:false,reason:'EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN'})
 }
})
