/**
 * Issue 0981 — an unreadable model answer must not be settled as a considered decision not to
 * extract.
 *
 * Everything here asserts on the settled record rather than on an extractor return value: each
 * case runs the real `PreparedAtomicUnitEmailMaterializationPipelineService` over the real
 * `DefaultEmailAtomicUnitSemanticCompiler`, captures the exact
 * `PreparedAtomicUnitEmailOutcomeCompletionInput` the settlement port receives (that input is what
 * `KyselyPreparedAtomicUnitEmailExecutionRepository.complete` writes to `prepared_job` and
 * `prepared_object_requirement`), and then runs it through the production
 * `normalizeEmailSettlement` to obtain the literal `prepared_job.status` value.
 *
 * Measured on the live ledger at 2026-09-09 over all 147 zero-unit atomic-unit jobs: 74
 * `EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID` and 63 `EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT` produced
 * byte-identical `prepared_object_requirement` rows (`state`, `readiness_status`, `retry_status`,
 * `blocker_code`, `failure_code`, `state_details_json`). The abstention code lived only in
 * `prepared_job.metrics_json`, which no non-evaluation consumer reads.
 */
import { describe, expect, it, vi } from 'vitest'

import type { ObjectRef } from '../atomic-units/AtomicUnitTypes'
import type { EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import {
  EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
  deriveEmailSourceParticipantRef,
  deriveEmailThreadIndependenceGroupId,
  type EmailEvidence,
  type EmailSemanticSourceGeneration,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { DefaultEmailAtomicUnitSemanticCompiler } from './EmailAtomicUnitSemanticExtractor'
import {
  normalizeEmailSettlement,
  type NormalizedEmailSettlement,
} from './PreparedAtomicUnitEmailExecutionMapping'
import {
  PreparedAtomicUnitEmailMaterializationPipelineService,
  type PreparedAtomicUnitEmailMaterializationDependencies,
  type PreparedAtomicUnitEmailMaterializationLease,
  type PreparedAtomicUnitEmailOutcomeCompletionInput,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const JOB = '22222222-2222-4222-8222-222222222222'
const SOURCE_REF_ID = '33333333-3333-4333-8333-333333333333'
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_REF_ID = '55555555-5555-4555-8555-555555555555'
const THREAD_ID = '66666666-6666-4666-8666-666666666666'
const ACCOUNT_ID = '77777777-7777-4777-8777-777777777777'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)

const ACTOR = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'microsoft',
  externalParticipantKey: 'author@example.test',
})
const RECIPIENT = deriveEmailSourceParticipantRef({
  tenantId: TENANT,
  sourceProvider: 'microsoft',
  externalParticipantKey: 'recipient@example.test',
})
const GROUP = deriveEmailThreadIndependenceGroupId({
  tenantId: TENANT,
  threadObjectRefId: THREAD_REF_ID,
})

const lease: PreparedAtomicUnitEmailMaterializationLease = {
  tenantId: TENANT,
  preparedJobId: JOB,
  workerId: 'email-worker-1',
  leaseGeneration: 7,
}

const messageRef: ObjectRef = {
  tenant_id: TENANT,
  object_type: 'email_message',
  object_id: MESSAGE_ID,
}
const messageEvidence: EmailEvidence = { kind: 'message', messageRef, sourceHash: HASH_A }

function generation(): EmailSemanticSourceGeneration {
  return {
    schema: EMAIL_SEMANTIC_SOURCE_GENERATION_SCHEMA,
    tenantId: TENANT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: SOURCE_REF_ID,
    sourceFamily: 'email_message',
    sourceObjectType: 'email_message',
    sourceObjectId: MESSAGE_ID,
    sourceHash: HASH_A,
    sourceVersion: '9',
    processingRevision: HASH_B,
    observedAt: '2026-08-07T08:00:00.000Z',
    recordedAt: '2026-08-07T08:01:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH_C,
    admissionPolicyRevision: `rules.sha256:${HASH_C}`,
    processingOutcome: 'processing',
    sourceAccountId: ACCOUNT_ID,
    providerMessageId: 'provider-message-1',
    threadObjectId: THREAD_ID,
    direction: 'inbound',
    sender: { sourceParticipantRef: ACTOR, addressNorm: 'author@example.test' },
    recipients: [{ sourceParticipantRef: RECIPIENT, addressNorm: 'recipient@example.test' }],
  } as EmailSemanticSourceGeneration
}

function evidenceBasis(): EmailAtomicUnitEvidenceBasis {
  return {
    evidence: messageEvidence,
    authorship: { kind: 'authored', sourceActorRef: ACTOR, attributedParticipantRef: null },
    sourceVersions: [{ object: messageRef, sourceVersion: '9' }],
    sensitivity: 'normal',
    observedAt: '2026-08-07T08:00:00.000Z',
  }
}

function preparedSource(): PreparedEmailMaterializationSource {
  return {
    expectedIndependenceGroupId: GROUP,
    evidenceBases: [evidenceBasis()],
    context: {
      sourceProvider: 'microsoft',
      participants: [
        {
          sourceParticipantRef: ACTOR,
          addressNorm: 'author@example.test',
          canonicalContactObjectRefIds: ['abababab-abab-4bab-8bab-abababababab'],
        },
      ],
      metadata: { clean_body_available: true, bounded_message_count: 1 },
    },
  }
}

function laneResult() {
  return {
    title: 'Subject',
    summaryShort: 'Summary',
    statusText: 'Ready',
    digestText: 'Digest',
    semanticType: 'email_message',
    intentLevel: 'medium' as const,
    urgencyLevel: 'low' as const,
    importanceLevel: 'medium' as const,
    confidenceScore: 0.9,
    detailRequired: true,
    detailReason: 'Exact source required',
    safeToAnswerFromOverview: false,
    fullEnrichmentEligible: true,
    missingContextFlags: [],
    ambiguityFlags: [],
    riskFlags: [],
    reasoningHints: [],
    recommendedNextToolCalls: [],
    extractedPeople: [],
    extractedCompanies: [],
    extractedTopics: [],
    projectionPayload: {},
    items: [],
    evidence: [],
  }
}

const terminalProvenance = {
  originRun: { tenant_id: TENANT, object_type: 'tool_artifact', object_id: JOB },
  originTurn: { tenant_id: TENANT, object_type: 'tool_artifact', object_id: JOB },
  terminalArtifact: { tenant_id: TENANT, object_type: 'tool_artifact', object_id: JOB },
} as never

/**
 * Runs the whole production settlement path for one raw provider answer and returns the record the
 * ledger would store: the settlement input plus the `prepared_job.status` production derives from
 * it.
 */
async function settleRawModelOutput(rawOutput: string): Promise<{
  readonly completion: PreparedAtomicUnitEmailOutcomeCompletionInput
  readonly jobStatus: NormalizedEmailSettlement['jobStatus']
  readonly retryScheduled: boolean
}> {
  const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
  const source = preparedSource()
  const sourceGeneration = generation()
  const captured: PreparedAtomicUnitEmailOutcomeCompletionInput[] = []

  const dependencies: PreparedAtomicUnitEmailMaterializationDependencies = {
    claims: {
      loadClaimed: vi.fn(async () => ({ ...lease, sourceGeneration, continuation: null })),
      readCurrentFence: vi.fn(async () => ({ generation: sourceGeneration, admitted: true })),
    },
    laneBridge: {
      buildForJob: vi.fn(async () => ({ state: 'ready' as const, lane: laneResult(), source })),
    },
    assetReadiness: {
      resolve: vi.fn(async () => ({
        state: 'ready_reusable' as const,
        reason: 'exact_fixed_point_reusable',
        artifactRefs: ['asset_text_segment:segment-1'],
        source,
      })),
    },
    extractor: {
      preflight: vi.fn(async () => ({ available: true as const })),
      // The real compiler decides the extraction result; only the provider call is stubbed out.
      extract: vi.fn(async (input) =>
        compiler.compile({
          claim: input.claim,
          preparedSource: input.preparedSource,
          promptBases: input.preparedSource.evidenceBases as never,
          runtime: {
            apiKey: 'secret',
            baseURL: null,
            providerName: 'openai',
            model: 'gpt-test',
            credentialId: 'credential-1',
          },
          rawOutput,
          terminalProvenance,
        })
      ),
    },
    contactAttribution: {
      attribute: vi.fn(async (input) => ({
        subjectResolution: {
          kind: 'unresolved' as const,
          sourceParticipantRef: input.sourceParticipantRef,
        },
        currentContactFactEligible: false,
        canonicalCandidateContactIds: [],
        deterministicSenderContactId: null,
      })),
    },
    candidateValidator: {
      validate: vi.fn(async ({ candidate }) => ({ ok: true as const, candidate })),
    },
    candidateRecords: {
      create: vi.fn(async () => ({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }) as never),
    },
    candidateStore: {
      intakeCandidate: vi.fn(async () => ({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }) as never),
    },
    reconciler: {
      reconcile: vi.fn(async () => ({
        status: 'materialized' as const,
        unitId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      })),
    },
    objectLinks: { linkForUnit: vi.fn(async () => ({ inserted: 0, existing: 0 })) },
    completion: {
      complete: vi.fn(async (input: PreparedAtomicUnitEmailOutcomeCompletionInput) => {
        captured.push(input)
        return { accepted: true as const, outcome: input.outcome }
      }),
    },
  }

  await new PreparedAtomicUnitEmailMaterializationPipelineService(dependencies).executeClaimed(
    lease
  )
  const completion = captured[0]
  if (!completion) throw new Error('SETTLEMENT_NOT_REACHED')
  // Attempt 1 of the ledger default max_attempts = 3: the first settlement of a fresh job.
  const normalized = normalizeEmailSettlement(completion, 1, 3)
  return {
    completion,
    jobStatus: normalized.jobStatus,
    retryScheduled: normalized.retryScheduled,
  }
}

// A well-formed envelope that says, in the contract's own words, "nothing here worth recording".
const CONSIDERED_ABSTENTION = JSON.stringify({
  abstain: true,
  abstention_reason: 'NO_EXPLICIT_STATEMENT',
  proposals: [],
})
// An answer that is not JSON at all.
const UNPARSEABLE = '{not-json'
// Syntactically valid JSON that is not the envelope contract.
const OFF_CONTRACT = JSON.stringify({ hello: 'world' })

describe('unreadable model output is settled distinguishably from a considered abstention', () => {
  it('settles an unparseable answer as a terminal failure naming the reason, not as a zero-unit success', async () => {
    const settled = await settleRawModelOutput(UNPARSEABLE)

    expect(settled.completion.outcome).toBe('failed_terminal')
    expect(settled.completion.failure).toEqual({
      code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
      class: 'provider',
    })
    expect(settled.jobStatus).toBe('permanent_error')
    // The stored record must not claim a processed zero-unit outcome.
    expect(settled.completion.processedUnitCount).toBeUndefined()
    expect(settled.completion.metrics.processing_outcome).toBe('failed_terminal')
    expect(settled.completion.metrics.abstention_code).toBeUndefined()
  })

  it('settles a syntactically valid answer that is not the envelope contract the same way', async () => {
    const settled = await settleRawModelOutput(OFF_CONTRACT)

    expect(settled.completion.outcome).toBe('failed_terminal')
    expect(settled.completion.failure?.code).toBe('EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID')
    expect(settled.jobStatus).toBe('permanent_error')
  })

  it('leaves a considered abstention exactly as it was: a completed zero-unit job carrying its reason', async () => {
    const settled = await settleRawModelOutput(CONSIDERED_ABSTENTION)

    expect(settled.completion.outcome).toBe('processed_zero_units')
    expect(settled.completion.processedUnitCount).toBe(0)
    expect(settled.completion.failure).toBeUndefined()
    expect(settled.completion.metrics.abstention_code).toBe(
      'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'
    )
    expect(settled.jobStatus).toBe('completed')
    expect(settled.retryScheduled).toBe(false)
  })

  it('stores the two cases as different records rather than the one row both used to produce', async () => {
    const unreadable = await settleRawModelOutput(UNPARSEABLE)
    const considered = await settleRawModelOutput(CONSIDERED_ABSTENTION)

    // Before this change both settled as outcome `processed_zero_units` / job status `completed`,
    // differing only in `prepared_job.metrics_json.abstention_code`, which no product consumer
    // reads. Every discriminator below is a column a consumer does read.
    expect(unreadable.completion.outcome).not.toBe(considered.completion.outcome)
    expect(unreadable.jobStatus).not.toBe(considered.jobStatus)
    expect(Boolean(unreadable.completion.failure)).not.toBe(Boolean(considered.completion.failure))
  })

  it('schedules no retry for an unreadable answer — the terminal state is distinct, not a retry policy', async () => {
    const settled = await settleRawModelOutput(UNPARSEABLE)

    expect(settled.retryScheduled).toBe(false)
    // Independent of the attempt counter: this never becomes a `retry_scheduled` job on any
    // attempt, so no additional provider spend follows from the reclassification.
    for (const attempt of [1, 2, 3]) {
      expect(normalizeEmailSettlement(settled.completion, attempt, 3).jobStatus).toBe(
        'permanent_error'
      )
      expect(normalizeEmailSettlement(settled.completion, attempt, 3).retryScheduled).toBe(false)
    }
  })
})
