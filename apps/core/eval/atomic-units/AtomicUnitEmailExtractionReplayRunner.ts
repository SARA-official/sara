import { createHash } from 'node:crypto'

import { stableOperationId } from '../../src/services/atomic-units/AtomicUnitStore'
import {
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  EmailSemanticSourceGenerationSchema,
  type EmailSemanticSourceGeneration,
  type EmailSourceParticipantRef,
} from '../../src/services/semantic-memory/sources/EmailSemanticSourceContracts'
import { compileEmailAtomicUnitSemanticCandidates } from '../../src/services/prepared-work/EmailAtomicUnitSemanticCompiler'
import { parseEmailAtomicUnitSemanticEnvelope } from '../../src/services/prepared-work/EmailAtomicUnitSemanticEnvelope'
import {
  buildEmailAtomicUnitSemanticInput,
  serializeEmailAtomicUnitSemanticInput,
  type EmailAtomicUnitSemanticPromptInput,
} from '../../src/services/prepared-work/EmailAtomicUnitSemanticInput'
import { selectEmailAtomicUnitSemanticPromptBases } from '../../src/services/prepared-work/EmailAtomicUnitSemanticPromptBasis'
import {
  assertSemanticEmailCandidate,
  validateGovernedEmailSemanticContract,
} from '../../src/services/prepared-work/GovernedEmailAtomicUnitPolicy'
import type { EmailAtomicUnitProviderArtifactProvenance } from '../../src/services/prepared-work/KyselyEmailAtomicUnitProviderArtifactRepository'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from '../../src/services/prepared-work/PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  atomicUnitEmailExtractionFixturePackSchema,
  type AtomicUnitEmailExtractionFixture,
  type AtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureContracts'

export const ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA =
  'sara.atomic-unit.email-extraction-replay-report.v1' as const

const FALLBACK_RECORDED_AT = '2000-01-01T00:00:00.000Z'

export type AtomicUnitEmailExtractionReplayDisposition =
  | Readonly<{
      disposition: 'candidate'
      label_key: string
      label_schema_version: '1.0.0'
    }>
  | Readonly<{
      disposition: 'abstained'
      abstention_code: string
    }>

export interface AtomicUnitEmailExtractionReplayObservation {
  readonly fixture_key: string
  readonly fixture_version: string
  readonly prompt_input_hash: string
  readonly actual: AtomicUnitEmailExtractionReplayDisposition
  readonly expected_match: true
}

export interface AtomicUnitEmailExtractionReplayReport {
  readonly schema: typeof ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA
  readonly pack_key: string
  readonly pack_version: string
  readonly fixture_count: number
  readonly observations: readonly AtomicUnitEmailExtractionReplayObservation[]
  readonly safety: Readonly<{
    eval_only: true
    provider_access: false
    network_access: false
    database_access: false
    persistence_access: false
    rollout_access: false
    promotion_allowed: false
  }>
}

interface SyntheticReplayRuntime {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly provenance: EmailAtomicUnitProviderArtifactProvenance
}

/**
 * Pure evaluation replay. The function intentionally accepts an already loaded pack so it has no
 * filesystem, provider, network, database, persistence, or rollout capability.
 */
export function replayAtomicUnitEmailExtractionFixturePack(
  input: AtomicUnitEmailExtractionFixturePack
): AtomicUnitEmailExtractionReplayReport {
  const pack = atomicUnitEmailExtractionFixturePackSchema.parse(input)
  assertEvalOnlyPack(pack)
  return {
    schema: ATOMIC_UNIT_EMAIL_EXTRACTION_REPLAY_REPORT_SCHEMA,
    pack_key: pack.pack_key,
    pack_version: pack.pack_version,
    fixture_count: pack.fixtures.length,
    observations: pack.fixtures.map(replayFixture),
    safety: {
      eval_only: true,
      provider_access: false,
      network_access: false,
      database_access: false,
      persistence_access: false,
      rollout_access: false,
      promotion_allowed: false,
    },
  }
}

function replayFixture(
  fixture: AtomicUnitEmailExtractionFixture
): AtomicUnitEmailExtractionReplayObservation {
  const serializedPrompt = serializeEmailAtomicUnitSemanticInput(fixture.recording.prompt_input)
  const promptHash = sha256(serializedPrompt)
  if (promptHash !== fixture.recording.prompt_input_hash) {
    throw new Error('EMAIL_EXTRACTION_REPLAY_PROMPT_HASH_MISMATCH')
  }

  const runtime = reconstructSyntheticRuntime(fixture, promptHash)
  const reconstructedPrompt = serializeEmailAtomicUnitSemanticInput(
    buildEmailAtomicUnitSemanticInput({
      claim: runtime.claim,
      preparedSource: runtime.preparedSource,
    })
  )
  if (reconstructedPrompt !== serializedPrompt) {
    throw new Error('EMAIL_EXTRACTION_REPLAY_PROMPT_RECONSTRUCTION_MISMATCH')
  }

  const eligibility = selectEmailAtomicUnitSemanticPromptBases(runtime.preparedSource.evidenceBases)
  let actual: AtomicUnitEmailExtractionReplayDisposition
  if (!eligibility.ok) {
    actual = { disposition: 'abstained', abstention_code: eligibility.code }
  } else {
    const decoded = parseRecordedOutput(fixture.recording.raw_model_output)
    if (!decoded.ok) {
      actual = {
        disposition: 'abstained',
        abstention_code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
      }
    } else {
      const parsed = parseEmailAtomicUnitSemanticEnvelope(decoded.value, {
        basisCount: fixture.recording.prompt_input.bases.length,
        participantCount: fixture.recording.prompt_input.participants.length,
      })
      actual = parsed.ok
        ? compileAndValidate(runtime, parsed.envelope)
        : { disposition: 'abstained', abstention_code: parsed.code }
    }
  }

  assertExpectedResult(fixture, actual)
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    prompt_input_hash: promptHash,
    actual,
    expected_match: true,
  }
}

function compileAndValidate(
  runtime: SyntheticReplayRuntime,
  modelEnvelope: Parameters<typeof compileEmailAtomicUnitSemanticCandidates>[0]['modelEnvelope']
): AtomicUnitEmailExtractionReplayDisposition {
  let compiled: ReturnType<typeof compileEmailAtomicUnitSemanticCandidates>
  try {
    compiled = compileEmailAtomicUnitSemanticCandidates({
      claim: runtime.claim,
      preparedSource: runtime.preparedSource,
      modelEnvelope,
      provider: 'fixture-neutral',
      model: 'recorded-output',
      provenance: runtime.provenance,
    })
  } catch {
    throw new Error('EMAIL_EXTRACTION_REPLAY_COMPILATION_FAILED')
  }
  // Every compiled candidate must clear the same fail-closed contracts as production intake,
  // even though the replay disposition reports only the first candidate's label.
  for (const candidateEnvelope of compiled.candidates) {
    try {
      assertSemanticEmailCandidate(runtime.claim, candidateEnvelope, candidateEnvelope.candidate)
    } catch {
      throw new Error('EMAIL_EXTRACTION_REPLAY_SEMANTIC_CONTRACT_REJECTED')
    }
    const governed = validateGovernedEmailSemanticContract({
      claim: runtime.claim,
      envelope: candidateEnvelope,
      preparedSource: runtime.preparedSource,
      candidate: candidateEnvelope.candidate,
    })
    if (!governed.ok) {
      throw new Error('EMAIL_EXTRACTION_REPLAY_GOVERNED_CONTRACT_REJECTED')
    }
  }
  const firstCandidate = compiled.candidates[0]
  if (!firstCandidate) {
    return {
      disposition: 'abstained',
      abstention_code: compiled.skippedCodes[0] ?? 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
    }
  }
  return {
    disposition: 'candidate',
    label_key: firstCandidate.candidate.meaning.label.key,
    label_schema_version: '1.0.0',
  }
}

function reconstructSyntheticRuntime(
  fixture: AtomicUnitEmailExtractionFixture,
  promptHash: string
): SyntheticReplayRuntime {
  const prompt = fixture.recording.prompt_input
  const tenantId = runtimeUuid(promptHash, 'tenant')
  const participantByIndex = new Map(
    prompt.participants.map((participant) => [
      participant.index,
      {
        sourceParticipantRef: deriveEmailSourceParticipantRef({
          tenantId,
          sourceProvider: 'fixture-neutral',
          externalParticipantKey: participant.address,
        }),
        addressNorm: participant.address,
      },
    ])
  )
  const messageIdByIndex = new Map(
    [...new Set(prompt.bases.map((basis) => basis.message_index))].map((messageIndex) => [
      messageIndex,
      runtimeUuid(promptHash, `message:${messageIndex}`),
    ])
  )
  const threadObjectId = runtimeUuid(promptHash, 'thread')
  const threadObjectRefId = runtimeUuid(promptHash, 'thread-ref')
  const preparedJobId = runtimeUuid(promptHash, 'prepared-job')
  const sourceObjectId =
    prompt.source_family === 'email_message'
      ? requiredMessageId(messageIdByIndex, 0)
      : threadObjectId
  const generation = sourceGeneration({
    prompt,
    promptHash,
    tenantId,
    sourceObjectId,
    threadObjectId,
    participantByIndex,
  })
  const claim: PreparedAtomicUnitEmailMaterializationClaim = {
    preparedJobId,
    tenantId,
    workerId: 'fixture-replay',
    leaseGeneration: 1,
    sourceGeneration: generation,
  }
  const preparedSource: PreparedEmailMaterializationSource = {
    expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
      tenantId,
      threadObjectRefId,
    }),
    evidenceBases: prompt.bases.map((basis) => {
      const basisContext = fixture.recording.basis_contexts[basis.index]
      if (!basisContext || basisContext.index !== basis.index) {
        throw new Error('EMAIL_EXTRACTION_REPLAY_BASIS_CONTEXT_MISMATCH')
      }
      const messageId = requiredMessageId(messageIdByIndex, basis.message_index)
      const messageRef = {
        tenant_id: tenantId,
        object_type: 'email_message' as const,
        object_id: messageId,
      }
      const sourceActorRef = participantRefOrSynthetic(
        participantByIndex,
        basis.sender_index,
        tenantId,
        `basis:${basis.index}:actor`
      )
      return {
        evidence:
          basis.source_field === 'subject'
            ? {
                kind: 'message_field' as const,
                messageRef,
                fieldName: 'subject' as const,
                fieldHash: sha256(basis.untrusted_text),
                sourceHash: runtimeHash(promptHash, `message-source:${basis.message_index}`),
              }
            : {
                kind: 'text_span' as const,
                messageRef,
                segmentRef: {
                  tenant_id: tenantId,
                  object_type: 'source_text_segment' as const,
                  object_id: runtimeUuid(promptHash, `segment:${basis.index}`),
                },
                startOffset: 0,
                endOffset: basis.untrusted_text.length,
                sourceHash: runtimeHash(promptHash, `message-source:${basis.message_index}`),
              },
        authorship: {
          kind: basis.authorship,
          sourceActorRef,
          attributedParticipantRef: basis.authorship === 'authored' ? null : sourceActorRef,
        },
        sourceVersions: [{ object: messageRef, sourceVersion: '1' }],
        sensitivity: basisContext.sensitivity,
        promptText: basis.untrusted_text,
        coordinateSpace:
          basisContext.coordinate_space === 'structured_field'
            ? undefined
            : basisContext.coordinate_space,
        ...(basis.observed_at ? { observedAt: basis.observed_at } : {}),
      }
    }),
    context: {
      sourceProvider: 'fixture-neutral',
      subject: prompt.subject,
      participants: prompt.participants.map((participant) => {
        const identity = participantByIndex.get(participant.index)!
        return { ...identity, canonicalContactObjectRefIds: [] }
      }),
      metadata: {},
    },
  }
  const attemptId = runtimeUuid(promptHash, 'provider-attempt')
  return {
    claim,
    preparedSource,
    provenance: {
      originRun: { tenant_id: tenantId, object_type: 'tool_artifact', object_id: preparedJobId },
      originTurn: { tenant_id: tenantId, object_type: 'tool_artifact', object_id: attemptId },
      terminalArtifact: {
        tenant_id: tenantId,
        object_type: 'tool_artifact',
        object_id: attemptId,
      },
    },
  }
}

function sourceGeneration(input: {
  readonly prompt: EmailAtomicUnitSemanticPromptInput
  readonly promptHash: string
  readonly tenantId: string
  readonly sourceObjectId: string
  readonly threadObjectId: string
  readonly participantByIndex: ReadonlyMap<
    number,
    Readonly<{ sourceParticipantRef: EmailSourceParticipantRef; addressNorm: string }>
  >
}): EmailSemanticSourceGeneration {
  const common = {
    schema: 'sara.email-semantic-source-generation.v1' as const,
    tenantId: input.tenantId,
    workspaceKey: runtimeUuid(input.promptHash, 'workspace'),
    scopeKind: 'tenant' as const,
    ownerUserId: null,
    objectRefId: runtimeUuid(input.promptHash, 'source-object-ref'),
    sourceHash: runtimeHash(input.promptHash, 'source'),
    sourceVersion: '1',
    processingRevision: runtimeHash(input.promptHash, 'processing-revision'),
    observedAt: input.prompt.observed_at,
    recordedAt:
      input.prompt.observed_at ??
      input.prompt.bases.find((basis) => basis.observed_at)?.observed_at ??
      FALLBACK_RECORDED_AT,
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: runtimeHash(input.promptHash, 'admission-policy'),
    admissionPolicyRevision: `rules.sha256:${runtimeHash(input.promptHash, 'admission-policy')}`,
    processingOutcome: 'processing' as const,
    sourceAccountId: runtimeUuid(input.promptHash, 'source-account'),
  }
  if (input.prompt.source_family === 'email_thread') {
    return EmailSemanticSourceGenerationSchema.parse({
      ...common,
      sourceFamily: 'email_thread',
      sourceObjectType: 'email_thread',
      sourceObjectId: input.sourceObjectId,
      providerThreadId: `fixture:${input.promptHash}`,
    })
  }

  const sender = participantIdentityOrSynthetic(
    input.participantByIndex,
    input.prompt.sender_index,
    input.tenantId,
    'message-sender'
  )
  const recipients = (input.prompt.recipient_indexes ?? []).flatMap((index) => {
    const participant = input.participantByIndex.get(index)
    return participant ? [participant] : []
  })
  return EmailSemanticSourceGenerationSchema.parse({
    ...common,
    sourceFamily: 'email_message',
    sourceObjectType: 'email_message',
    sourceObjectId: input.sourceObjectId,
    providerMessageId: `fixture:${input.promptHash}`,
    threadObjectId: input.threadObjectId,
    direction: input.prompt.direction,
    sender,
    recipients:
      recipients.length > 0
        ? recipients
        : [syntheticParticipant(input.tenantId, 'message-recipient')],
  })
}

function parseRecordedOutput(
  rawOutput: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawOutput) }
  } catch {
    return { ok: false }
  }
}

function assertExpectedResult(
  fixture: AtomicUnitEmailExtractionFixture,
  actual: AtomicUnitEmailExtractionReplayDisposition
): void {
  if (fixture.expected.disposition !== actual.disposition) {
    throw new Error('EMAIL_EXTRACTION_REPLAY_EXPECTED_DISPOSITION_MISMATCH')
  }
  if (actual.disposition === 'candidate') {
    if (
      fixture.expected.abstention_code !== null ||
      fixture.label_key !== actual.label_key ||
      fixture.label_schema_version !== actual.label_schema_version
    ) {
      throw new Error('EMAIL_EXTRACTION_REPLAY_EXPECTED_CANDIDATE_MISMATCH')
    }
    return
  }
  if (fixture.expected.abstention_code !== actual.abstention_code) {
    throw new Error('EMAIL_EXTRACTION_REPLAY_EXPECTED_ABSTENTION_MISMATCH')
  }
}

function assertEvalOnlyPack(pack: AtomicUnitEmailExtractionFixturePack): void {
  if (
    !pack.execution_policy.eval_only ||
    pack.execution_policy.promotion_allowed ||
    pack.execution_policy.consumer_promotion_allowed
  ) {
    throw new Error('EMAIL_EXTRACTION_REPLAY_EVAL_ONLY_REQUIRED')
  }
}

function participantIdentityOrSynthetic(
  participants: ReadonlyMap<
    number,
    Readonly<{ sourceParticipantRef: EmailSourceParticipantRef; addressNorm: string }>
  >,
  index: number | undefined,
  tenantId: string,
  role: string
): Readonly<{ sourceParticipantRef: EmailSourceParticipantRef; addressNorm: string }> {
  return (
    (index === undefined ? undefined : participants.get(index)) ??
    syntheticParticipant(tenantId, role)
  )
}

function participantRefOrSynthetic(
  participants: ReadonlyMap<
    number,
    Readonly<{ sourceParticipantRef: EmailSourceParticipantRef; addressNorm: string }>
  >,
  index: number | null,
  tenantId: string,
  role: string
): EmailSourceParticipantRef {
  return (
    (index === null ? undefined : participants.get(index)?.sourceParticipantRef) ??
    syntheticParticipant(tenantId, role).sourceParticipantRef
  )
}

function syntheticParticipant(
  tenantId: string,
  role: string
): Readonly<{ sourceParticipantRef: EmailSourceParticipantRef; addressNorm: string }> {
  const addressNorm = `${runtimeHash(tenantId, role).slice(0, 16)}@runtime.example.test`
  return {
    sourceParticipantRef: deriveEmailSourceParticipantRef({
      tenantId,
      sourceProvider: 'fixture-neutral',
      externalParticipantKey: addressNorm,
    }),
    addressNorm,
  }
}

function requiredMessageId(messageIds: ReadonlyMap<number, string>, index: number): string {
  const messageId = messageIds.get(index)
  if (!messageId) throw new Error('EMAIL_EXTRACTION_REPLAY_MESSAGE_ID_MISSING')
  return messageId
}

function runtimeUuid(promptHash: string, role: string): string {
  return stableOperationId('email-extraction-fixture-replay-runtime-v1', { promptHash, role })
}

function runtimeHash(promptHash: string, role: string): string {
  return sha256(`${promptHash}\u0000${role}`)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
