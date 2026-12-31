import { selectEmailReplacementCandidates } from './EmailAtomicUnitReplacementCandidates'
import { prepareEmailExtractionContinuation, splitEmailExtractionRange } from './EmailAtomicUnitSemanticContinuation'
import { buildEmailMailContext } from './EmailAtomicUnitMailContext'
import { parseEmailAtomicUnitSemanticEnvelope } from './EmailAtomicUnitSemanticEnvelope'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AIBudgetExceededError } from '../../ai-runtime/usage/budget'
import { KyselyEmailInboundGateVerdictReader } from '../atomic-units/EmailInboundGateVerdictReader'
import { atomicUnitEmailExtractionScopedActivationWaivers } from '../atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EmailSemanticSourceGenerationSchema } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { createRecordingKysely } from '../../tests/recording-kysely'
import {
  DefaultEmailAtomicUnitSemanticCompiler,
  EmailAtomicUnitSemanticExtractor,
  providerFailure,
  type EmailAtomicUnitSemanticExtractorDependencies,
} from './EmailAtomicUnitSemanticExtractor'
import {
  MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
  type PreparedAtomicUnitEmailMaterializationClaim,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const JOB_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const MESSAGE_ID = '55555555-5555-4555-8555-555555555555'
const MESSAGE_REF_ID = '66666666-6666-4666-8666-666666666666'
const SEGMENT_REF_ID = '77777777-7777-4777-8777-777777777777'
const HASH = 'a'.repeat(64)
const POLICY_HASH = 'b'.repeat(64)
const PARTICIPANT = `email-participant:sha256:${'c'.repeat(64)}`

function claim(family: 'email_message' | 'email_thread' | 'email_attachment' = 'email_message') {
  const common = {
    schema: 'sara.email-semantic-source-generation.v1',
    tenantId: TENANT_ID,
    workspaceKey: '00000000-0000-4000-8000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    objectRefId: MESSAGE_REF_ID,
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
  const sourceGeneration =
    family === 'email_message'
      ? EmailSemanticSourceGenerationSchema.parse({
          ...common,
          sourceFamily: family,
          sourceObjectType: family,
          sourceObjectId: MESSAGE_ID,
          sourceAccountId: ACCOUNT_ID,
          providerMessageId: 'provider-message',
          threadObjectId: '88888888-8888-4888-8888-888888888888',
          direction: 'inbound',
          sender: { sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.com' },
          recipients: [{ sourceParticipantRef: PARTICIPANT, addressNorm: 'recipient@example.com' }],
        })
      : family === 'email_thread'
        ? EmailSemanticSourceGenerationSchema.parse({
            ...common,
            sourceFamily: family,
            sourceObjectType: family,
            sourceObjectId: '88888888-8888-4888-8888-888888888888',
            sourceAccountId: ACCOUNT_ID,
            providerThreadId: 'provider-thread',
          })
        : EmailSemanticSourceGenerationSchema.parse({
            ...common,
            sourceFamily: family,
            sourceObjectType: family,
            sourceObjectId: '99999999-9999-4999-8999-999999999999',
            parentMessageObjectId: MESSAGE_ID,
            providerAttachmentId: 'provider-attachment',
            attachmentChecksum: HASH,
            assetVersionObjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            assetVersionTextHash: HASH,
          })
  return {
    preparedJobId: JOB_ID,
    tenantId: TENANT_ID,
    workerId: 'worker-1',
    leaseGeneration: 1,
    sourceGeneration,
  } satisfies PreparedAtomicUnitEmailMaterializationClaim
}

function source(
  options: { raw?: boolean; promptText?: string; sensitivity?: 'normal' | 'sensitive' } = {}
) {
  return {
    expectedIndependenceGroupId: `email-thread:sha256:${HASH}`,
    evidenceBases: [
      {
        evidence: {
          kind: 'text_span',
          messageRef: {
            tenant_id: TENANT_ID,
            object_type: 'email_message',
            object_id: MESSAGE_ID,
          },
          segmentRef: {
            tenant_id: TENANT_ID,
            object_type: 'source_text_segment',
            object_id: SEGMENT_REF_ID,
          },
          startOffset: 0,
          endOffset: 11,
          sourceHash: HASH,
        },
        authorship: {
          kind: 'authored',
          sourceActorRef: PARTICIPANT,
          attributedParticipantRef: PARTICIPANT,
        },
        sourceVersions: [
          {
            object: {
              tenant_id: TENANT_ID,
              object_type: 'email_message',
              object_id: MESSAGE_ID,
            },
            sourceVersion: '1',
          },
        ],
        sensitivity: options.sensitivity ?? 'normal',
        promptText: options.promptText ?? 'Hello world',
        coordinateSpace: options.raw ? 'raw_body' : 'clean_body',
      },
    ],
    context: { sourceProvider: 'gmail', subject: 'Hello', participants: [], metadata: {} },
  } satisfies PreparedEmailMaterializationSource
}

function dependencies(): EmailAtomicUnitSemanticExtractorDependencies {
  return {
    rollout: {
      isExecutionAllowed: vi.fn().mockResolvedValue(true),
      withProviderEgressFence: vi.fn(async (_key, operation) => ({
        status: 'allowed' as const,
        value: await operation(),
      })),
    },
    runtimeResolver: {
      resolve: vi.fn().mockResolvedValue({
        apiKey: 'secret',
        baseURL: null,
        providerName: 'openai',
        model: 'gpt-test',
        credentialId: 'credential-1',
      }),
    },
    accountUsers: { findUserId: vi.fn().mockResolvedValue(USER_ID) },
    provider: {
      invoke: vi.fn().mockResolvedValue({ rawOutput: '{}', attemptId: USER_ID }),
    },
    messageGate: {
      readProviderAdmissionFacts: vi.fn().mockImplementation(async () => ({
        direction: 'inbound', gate_decision: 'keep_normal', triage_route: 'inbox',
        original_mail_at: new Date(), gate_lookback_start: null,
      })),
    },
    artifacts: {
      register: vi.fn().mockResolvedValue({
        originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: JOB_ID },
        originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: USER_ID },
        terminalArtifact: {
          tenant_id: TENANT_ID,
          object_type: 'tool_artifact',
          object_id: USER_ID,
        },
      }),
    },
    compiler: {
      buildRequest: vi.fn().mockResolvedValue({ systemPrompt: 'system', userPrompt: 'user' }),
      compile: vi.fn().mockResolvedValue({ status: 'completed', candidates: [] }),
    },
    attachment: { extract: vi.fn().mockResolvedValue({ status: 'completed', candidates: [] }) },
    // These tests model a fully qualified rollout; the scoped-waiver fence has its own tests below.
    scopedActivationWaivers: [],
  }
}

function inWorkerContext<T>(operation: () => T): T {
  return runWithDatabaseTenantContext(
    { tenantId: TENANT_ID, tenantRole: 'worker', userId: null, isPlatformAdmin: false },
    operation
  )
}

function extractionInput(
  sourceClaim: PreparedAtomicUnitEmailMaterializationClaim,
  preparedSource: PreparedEmailMaterializationSource = source()
) {
  return {
    claim: sourceClaim,
    preparedSource,
    lane: null,
    attachmentReadiness: null,
    continuation: null,
    maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
  }
}

describe('Fresh email-message provider admission', () => {
  const recent = {
    direction: 'inbound', gate_decision: 'keep_normal', triage_route: 'inbox',
    original_mail_at: new Date('2026-11-30T12:00:00Z'),
    gate_lookback_start: new Date('2026-11-24T12:00:00Z'),
  }
  const older = new Date('2026-11-23T12:00:00Z')

  beforeEach(() => vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-11-01T00:00:00Z'))
  afterEach(() => vi.unstubAllEnvs())

  function portsForMessage() {
    return { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true) }
  }

  async function extract(ports: EmailAtomicUnitSemanticExtractorDependencies, input = extractionInput(claim())) {
    return inWorkerContext(async () => {
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      expect(await extractor.preflight({ claim: input.claim, maxCandidates: input.maxCandidates }))
        .toEqual({ available: true })
      return extractor.extract(input)
    })
  }

  it.each([
    ['old inbound', { original_mail_at: older }, 'OUTSIDE_GATE_WINDOW'],
    ['old outbound', { original_mail_at: older, direction: 'outbound', gate_decision: null }, 'OUTSIDE_GATE_WINDOW'],
    ['runtime cutoff', { original_mail_at: new Date('2026-11-01T00:00:00Z'), gate_lookback_start: null },
      'BEFORE_BACKGROUND_CUTOFF'],
    ['missing original time', { original_mail_at: null }, 'ORIGINAL_MAIL_TIME_UNAVAILABLE'],
    ['drop', { gate_decision: 'drop' }, 'INBOUND_SPAM_EXCLUDED'],
    ['quarantine', { gate_decision: 'quarantine' }, 'INBOUND_SPAM_EXCLUDED'],
    ['spam route on KEEP', { triage_route: 'SPAM' }, 'INBOUND_SPAM_EXCLUDED'],
  ] as const)('settles %s as an abstention before paying for an assessment', async (_label, facts, reason) => {
    const ports = portsForMessage()
    vi.mocked(ports.messageGate.readProviderAdmissionFacts).mockResolvedValue({ ...recent, ...facts })
    const prepared = source()
    const assessmentOnly = { ...prepared, evidenceBases: [], context: { ...prepared.context,
      assessmentInput: { untrustedText: 'A reminder requires a response.' },
      metadata: { assessment_only: true, knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED' },
    } }
    expect(await extract(ports, extractionInput(claim(), assessmentOnly))).toEqual({
      status: 'completed', candidates: [], abstentionCode: `EMAIL_EXTRACTION_${reason}`,
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it.each(['personal KEEP', 'actionable automated KEEP'])('runs the existing path for %s', async label => {
    const ports = portsForMessage()
    vi.mocked(ports.messageGate.readProviderAdmissionFacts).mockResolvedValue(recent)
    const prepared = source()
    const input = label === 'personal KEEP' ? prepared : {
      ...prepared, evidenceBases: [],
      context: { ...prepared.context, assessmentInput: { untrustedText: 'Your filing is due tomorrow.' },
        metadata: { assessment_only: true, knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED' } },
    }
    expect(await extract(ports, extractionInput(claim(), input))).toEqual({ status: 'completed', candidates: [] })
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
    expect(ports.compiler.compile).toHaveBeenCalledOnce()
  })

  it('reads the current tenant-scoped verdict again before a new repair call', async () => {
    const { db, queries } = createRecordingKysely(index =>
      [index === 0 ? recent : { ...recent, gate_decision: 'drop' }]
    )
    try {
      const ports = { ...portsForMessage(), messageGate: new KyselyEmailInboundGateVerdictReader(db) }
      vi.mocked(ports.compiler.compile).mockResolvedValueOnce({
        status: 'failed_terminal', code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID', failureClass: 'provider',
      })
      expect(await extract(ports)).toEqual({
        status: 'completed', candidates: [], abstentionCode: 'EMAIL_EXTRACTION_INBOUND_SPAM_EXCLUDED',
      })
      expect(ports.provider.invoke).toHaveBeenCalledOnce()
      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query.parameters).toEqual(['email_gate_lane_a', TENANT_ID, MESSAGE_ID, ACCOUNT_ID])
        expect(query.sql).toContain('settings.tenant_id = m.tenant_id AND settings.user_id = m.user_id')
        expect(query.sql).toContain('WHERE tenant_id = m.tenant_id AND email_id = m.id')
      }
    } finally {
      await db.destroy()
    }
  })

  it('refuses fresh egress when the claimed message is missing from its tenant and account scope', async () => {
    const ports = portsForMessage()
    vi.mocked(ports.messageGate.readProviderAdmissionFacts).mockResolvedValue(undefined)
    expect(await extract(ports)).toEqual({
      status: 'stale_reprocess_required', reason: 'EMAIL_EXTRACTION_MESSAGE_UNAVAILABLE',
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('completes a retained paid answer on a later lease without evaluating fresh egress', async () => {
    const ports = { ...portsForMessage(), paidResults: {
      read: vi.fn().mockResolvedValue({ rawOutput: '{}', attemptId: USER_ID }),
      requestIdentity: vi.fn(),
      retain: vi.fn(),
    } }
    vi.mocked(ports.messageGate.readProviderAdmissionFacts).mockResolvedValue({ ...recent, original_mail_at: older })
    const laterLease = { ...claim(), workerId: 'worker-2', leaseGeneration: 2 }
    expect(await extract(ports, extractionInput(laterLease))).toEqual({ status: 'completed', candidates: [] })
    expect(ports.compiler.compile).toHaveBeenCalledOnce()
    expect(ports.messageGate.readProviderAdmissionFacts).not.toHaveBeenCalled()
    expect(ports.paidResults.requestIdentity).not.toHaveBeenCalled()
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })
})

describe('EmailAtomicUnitSemanticExtractor', () => {
  it('replays a retained paid answer after a settlement DB failure and a new lease without another HTTP call', async () => {
    let retained: {rawOutput:string;attemptId:string} | null = null
    const ports = { ...dependencies(), paidResults: {
      read: vi.fn(async () => retained),
      requestIdentity: vi.fn(async () => ({logicalRequestId:JOB_ID,accountingAttemptId:USER_ID})),
      retain: vi.fn(async (_key: unknown, result: {rawOutput:string;attemptId:string}) => { retained=result }),
    } }
    vi.mocked(ports.artifacts.register).mockRejectedValueOnce(Object.assign(new Error('lock unavailable'),{code:'55P03'}))
    await inWorkerContext(async () => {
      const first = new EmailAtomicUnitSemanticExtractor(ports)
      const initial = claim()
      await first.preflight({claim:initial,maxCandidates:8})
      await expect(first.extract(extractionInput(initial))).rejects.toMatchObject({code:'55P03'})
      expect(retained).toEqual({rawOutput:'{}',attemptId:USER_ID})
      const next = {...initial,workerId:'worker-2',leaseGeneration:2}
      const resumed = new EmailAtomicUnitSemanticExtractor(ports)
      await resumed.preflight({claim:next,maxCandidates:8})
      await expect(resumed.extract(extractionInput(next))).resolves.toMatchObject({status:'completed'})
    })
    expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
    expect(ports.paidResults.retain).toHaveBeenCalledTimes(1)
    expect(ports.compiler.compile).toHaveBeenCalledTimes(1)
  })

  it('does not replay even a paid answer after source admission is withdrawn', async () => {
    const ports = { ...dependencies(), modelSourceAllowed:vi.fn().mockResolvedValue(false), paidResults: {
      read:vi.fn().mockResolvedValue({rawOutput:'{}',attemptId:USER_ID}),
      requestIdentity:vi.fn(),retain:vi.fn(),
    } }
    await inWorkerContext(async () => {
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const initial=claim()
      await extractor.preflight({claim:initial,maxCandidates:8})
      await expect(extractor.extract(extractionInput(initial))).resolves.toMatchObject({status:'blocked_policy'})
    })
    expect(ports.paidResults.read).not.toHaveBeenCalled()
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('rechecks admission before the paid call even after a successful preflight', async () => {
    const ports = { ...dependencies(),
      processingAllowed: vi.fn().mockResolvedValue(true),
      modelSourceAllowed: vi.fn().mockResolvedValue(true),
    }
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    await inWorkerContext(async () => {
      await expect(extractor.preflight({ claim: sourceClaim, maxCandidates: 8 }))
        .resolves.toEqual({ available: true })
      // A genuine revocation between preflight and extraction must still prevent egress.
      ports.modelSourceAllowed.mockResolvedValueOnce(false)
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toMatchObject({
        status: 'blocked_policy', reason: 'EMAIL_EXTRACTION_PROCESSING_POLICY_BLOCKED',
      })
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('hands its admission check to the provider for a retry or a fallback', async () => {
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true), modelSourceAllowed: vi.fn().mockResolvedValue(true) }
    const extractor = new EmailAtomicUnitSemanticExtractor(ports), sourceClaim = claim()
    await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      await extractor.extract(extractionInput(sourceClaim))
    })
    const { recheckSource } = vi.mocked(ports.provider.invoke).mock.calls[0]![0]
    await expect(recheckSource!()).resolves.toBeUndefined()
    ports.modelSourceAllowed.mockResolvedValue(false)
    await expect(recheckSource!()).rejects.toThrow('EMAIL_EXTRACTION_PROCESSING_POLICY_BLOCKED')
  })

  it('repairs a schema-invalid answer once on the same model with separate fenced provenance', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    const compile = vi.spyOn(ports.compiler, 'compile')
    const invalid = JSON.stringify({
      abstain: 'secret-invalid-value',
      abstention_reason: null,
      proposals: [],
      'secret-unknown-field': 'secret-unknown-value',
    })
    vi.mocked(ports.provider.invoke).mockImplementation(async (request) => ({
      rawOutput: vi.mocked(ports.provider.invoke).mock.calls.length === 1
        ? invalid
        : JSON.stringify({ abstain: true, abstention_reason: 'NO_ELIGIBLE_STATEMENT', proposals: [] }),
      attemptId: request.logicalRequestId,
      finishReason: 'stop',
    }))
    vi.mocked(ports.artifacts.register).mockImplementation(async ({ attemptId }) => ({
      originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: JOB_ID },
      originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: attemptId },
      terminalArtifact: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: attemptId },
    }))
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      return extractor.extract(extractionInput(sourceClaim))
    })
    expect(result).toMatchObject({ status: 'completed', candidates: [] })
    const [first, repair] = vi.mocked(ports.provider.invoke).mock.calls.map(([request]) => request)
    expect(ports.provider.invoke).toHaveBeenCalledTimes(2)
    expect(repair.runtime).toBe(first.runtime)
    expect(repair.systemPrompt).toBe(first.systemPrompt)
    expect(repair.systemPrompt).toMatch(/Write every summary in the language of the source mail; never translate\. Also assess the entire supplied current-mail evidence.*include the concrete decision_question when needs_decision=true\.$/)
    expect(repair.userPrompt).toContain(first.userPrompt)
    expect(repair.userPrompt).toContain('invalid_type')
    expect(repair.userPrompt).toContain('abstain')
    expect(repair.userPrompt).not.toContain('secret-invalid-value')
    expect(repair.userPrompt).not.toContain('secret-unknown-field')
    expect(repair.userPrompt).not.toContain('secret-unknown-value')
    expect(repair.logicalRequestId).not.toBe(first.logicalRequestId)
    expect(ports.runtimeResolver.resolve).toHaveBeenCalledOnce()
    expect(ports.rollout.withProviderEgressFence).toHaveBeenCalledTimes(2)
    expect(ports.artifacts.register).toHaveBeenCalledTimes(2)
    expect(compile.mock.calls[1][0].terminalProvenance.terminalArtifact.object_id).toBe(repair.logicalRequestId)
  })

  it('keeps a second invalid response terminal without a third model attempt', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({ rawOutput: '{broken-json', attemptId: USER_ID, finishReason: 'stop' })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      return extractor.extract(extractionInput(sourceClaim))
    })
    expect(result).toMatchObject({ status: 'failed_terminal', code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID' })
    expect(ports.provider.invoke).toHaveBeenCalledTimes(2)
    expect(vi.mocked(ports.provider.invoke).mock.calls[1][0].userPrompt).toContain('invalid_json')
    expect(vi.mocked(ports.provider.invoke).mock.calls[1][0].userPrompt).not.toContain('{broken-json')
  })

  it('honors a revoked egress fence before the schema repair', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({ rawOutput: '{}', attemptId: USER_ID, finishReason: 'stop' })
    vi.mocked(ports.rollout.withProviderEgressFence)
      .mockImplementationOnce(async (_key, operation) => ({ status: 'allowed' as const, value: await operation() }))
      .mockResolvedValueOnce({ status: 'disabled' })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      return extractor.extract(extractionInput(sourceClaim))
    })
    expect(result).toEqual({ status: 'blocked_policy', reason: 'EMAIL_EXTRACTION_ROLLOUT_DISABLED' })
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
    expect(ports.artifacts.register).toHaveBeenCalledOnce()
  })

  it('does not turn missing provenance into a schema repair', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({ rawOutput: '{}', attemptId: USER_ID, finishReason: 'stop' })
    vi.mocked(ports.artifacts.register).mockRejectedValue(new Error('unavailable'))
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      return extractor.extract(extractionInput(sourceClaim))
    })
    expect(result).toMatchObject({ status: 'failed_retryable', code: 'EMAIL_EXTRACTION_PROVENANCE_UNAVAILABLE' })
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
  })

  it.each(['content_filter', null])(
    'does not report a parseable %s provider finish as complete',
    async (finishReason) => {
      const ports = dependencies()
      vi.mocked(ports.provider.invoke).mockResolvedValue({
        rawOutput: '{}',
        attemptId: USER_ID,
        finishReason,
      })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      const result = await inWorkerContext(async () => {
        await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
        return extractor.extract(extractionInput(sourceClaim))
      })
      expect(result).toEqual({
        status: 'failed_terminal',
        code: 'EMAIL_EXTRACTION_PROVIDER_FINISH_INCOMPLETE',
        failureClass: 'provider',
      })
      expect(ports.compiler.compile).not.toHaveBeenCalled()
    }
  )

  it.each(['stop', 'length'])(
    'preserves provider finish state %s even for parseable JSON',
    async (finishReason) => {
      const ports = dependencies()
      vi.mocked(ports.provider.invoke).mockResolvedValue({
        rawOutput: '{"abstain":false,"proposals":[]}',
        attemptId: USER_ID,
        finishReason,
      })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      const result = await inWorkerContext(async () => {
        await extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
        return extractor.extract(extractionInput(sourceClaim))
      })
      if (finishReason === 'length') {
        expect(result).toEqual({
          status: 'failed_terminal',
          code: 'EMAIL_EXTRACTION_SOURCE_SPAN_UNSUPPORTED',
          failureClass: 'provider',
        })
        expect(ports.compiler.compile).not.toHaveBeenCalled()
      } else {
        expect(result.status).toBe('completed')
        expect(ports.compiler.compile).toHaveBeenCalledOnce()
      }
    }
  )

  it('resumes a measured output split and assigns a boundary-crossing fact only to its primary span', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    const text = 'The release is approved. It starts on Monday.'
    const base = source({ promptText: text })
    const prepared = {
      ...base,
      evidenceBases: base.evidenceBases.map((basis) => ({
        ...basis,
        observedAt: '2026-08-14T10:00:00.000Z',
        evidence: { ...basis.evidence, endOffset: text.length },
      })),
      context: {
        ...base.context,
        participants: [
          {
            sourceParticipantRef: PARTICIPANT,
            addressNorm: 'sender@example.com',
            canonicalContactObjectRefIds: [],
          },
        ],
      },
    }
    const sourceClaim = claim()
    let calls = 0
    vi.mocked(ports.provider.invoke).mockImplementation(async (request) => {
      calls += 1
      if (calls === 1) return { rawOutput: '{}', attemptId: USER_ID, finishReason: 'length' }
      const payload = JSON.parse(request.userPrompt)
      const focus = payload.extraction_focus[0]
      expect(payload.source.bases[0].untrusted_text).toBe(text)
      const proposals =
        focus.start === 0
          ? [
              {
                basis_index: 0,
                category: 'decision',
                label_key: 'email.confirmed_decision',
                summary: 'The release is approved and starts on Monday.',
                attribution: 'sender_explicit',
                subject_selection: { kind: 'unresolved' },
                confidence: 0.9,
                source_span: { start: 0, end: text.length, quote: text },
              },
            ]
          : []
      return {
        rawOutput: JSON.stringify({
          abstain: proposals.length === 0,
          abstention_reason: proposals.length ? null : 'NO_ELIGIBLE_STATEMENT',
          proposals,
        }),
        attemptId: USER_ID,
        finishReason: 'stop',
      }
    })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const execute = async (continuation: Parameters<typeof extractor.extract>[0]['continuation']) =>
      inWorkerContext(async () => {
        await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
        return extractor.extract({
          ...extractionInput(sourceClaim, prepared),
          maxCandidates: 8,
          continuation,
        })
      })
    const first = await execute(null)
    expect(first).toMatchObject({
      status: 'partial',
      remainingUnitCount: null,
      remainingSourceSpanCount: 2,
    })
    if (first.status !== 'partial') throw new Error('expected partial')
    const second = await execute(first.continuation)
    expect(second).toMatchObject({
      status: 'partial',
      remainingUnitCount: null,
      remainingSourceSpanCount: 1,
    })
    if (second.status !== 'partial') throw new Error('expected partial')
    expect(second.candidates).toHaveLength(1)
    const replay = await execute(first.continuation)
    expect(replay.status).toBe('partial')
    if (replay.status === 'partial')
      expect(replay.candidates[0]?.candidate.idempotency_key).toBe(
        second.candidates[0]?.candidate.idempotency_key
      )
    const last = await execute(second.continuation)
    expect(last).toMatchObject({ status: 'completed', candidates: [] })
  })

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const)(
    'resolves a cross-basis pronoun exactly once and rejects context-only ownership=%s with subject basis=%s',
    async (contextOnly, subjectBasis) => {
      const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
      const texts = ['The release is approved.', 'It starts Monday.']
      const original = source({ promptText: texts[0] })
      const basis = original.evidenceBases[0]!
      const prepared = {
        ...original,
        evidenceBases: texts.map((text, index) => ({
          ...basis,
          promptText: text,
          observedAt: '2026-08-14T10:00:00.000Z',
          coordinateSpace: subjectBasis && index === 0 ? undefined : basis.coordinateSpace,
          evidence:
            subjectBasis && index === 0
              ? {
                  kind: 'message_field' as const,
                  messageRef: basis.evidence.messageRef,
                  fieldName: 'subject' as const,
                  fieldHash: createHash('sha256').update(text).digest('hex'),
                  sourceHash: basis.evidence.sourceHash,
                }
              : {
                  ...basis.evidence,
                  segmentRef: {
                    ...basis.evidence.segmentRef,
                    object_id: index ? '99999999-9999-4999-8999-999999999999' : SEGMENT_REF_ID,
                  },
                  endOffset: text.length,
                },
        })),
        context: {
          ...original.context,
          participants: [
            {
              sourceParticipantRef: PARTICIPANT,
              addressNorm: 'sender@example.com',
              canonicalContactObjectRefIds: [],
            },
          ],
        },
      }
      let calls = 0
      vi.mocked(ports.provider.invoke).mockImplementation(async (request) => {
        calls += 1
        if (calls === 1) return { rawOutput: '{}', attemptId: USER_ID, finishReason: 'length' }
        const payload = JSON.parse(request.userPrompt)
        expect(
          payload.source.bases.map((entry: { untrusted_text: string }) => entry.untrusted_text)
        ).toEqual(texts)
        const firstPrimary = payload.extraction_focus[0].end > 0
        const index = contextOnly ? 1 : 0
        const proposals = firstPrimary
          ? [
              {
                basis_index: index,
                category: 'decision',
                label_key: 'email.confirmed_decision',
                summary: 'The release is approved and starts Monday.',
                attribution: 'sender_explicit',
                subject_selection: { kind: 'unresolved' },
                confidence: 0.9,
                source_span: { start: 0, end: texts[index]!.length, quote: texts[index] },
              },
            ]
          : []
        return {
          rawOutput: JSON.stringify({
            abstain: !firstPrimary,
            abstention_reason: firstPrimary ? null : 'NO_ELIGIBLE_STATEMENT',
            proposals,
          }),
          attemptId: USER_ID,
          finishReason: 'stop',
        }
      })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      const execute = (continuation: Parameters<typeof extractor.extract>[0]['continuation']) =>
        inWorkerContext(async () => {
          await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
          return extractor.extract({ ...extractionInput(sourceClaim, prepared), continuation })
        })
      const first = await execute(null)
      expect(first).toMatchObject({ status: 'partial' })
      if (first.status !== 'partial') throw new Error('Expected output split')
      const second = await execute(first.continuation)
      if (contextOnly) {
        expect(second).toMatchObject({
          status: 'failed_terminal',
          code: 'EMAIL_EXTRACTION_SOURCE_SPAN_INVALID',
        })
        return
      }
      if (second.status !== 'partial') throw new Error(JSON.stringify(second))
      expect(second.candidates).toHaveLength(1)
      if (subjectBasis)
        expect(second.candidates[0]!.candidate.evidence_refs[0]!.locator).toEqual({
          type: 'structured_field',
          field_path: ['subject'],
        })
      expect(await execute(second.continuation)).toMatchObject({
        status: 'completed',
        candidates: [],
      })
    }
  )

  it.each([false, true])(
    'processes twelve facts with a finite eight-candidate hint, measured input overflow=%s',
    async (overflow) => {
      const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
      const statements = Array.from({ length: 12 }, (_, index) => `Release ${index} is approved. `)
      const text = statements.join('')
      const base = source({ promptText: text })
      const prepared = {
        ...base,
        evidenceBases: base.evidenceBases.map((basis) => ({
          ...basis,
          observedAt: '2026-08-14T10:00:00.000Z',
          evidence: { ...basis.evidence, endOffset: text.length },
        })),
        context: {
          ...base.context,
          participants: [
            {
              sourceParticipantRef: PARTICIPANT,
              addressNorm: 'sender@example.com',
              canonicalContactObjectRefIds: [],
            },
          ],
        },
      }
      vi.mocked(ports.provider.invoke).mockImplementation(async (request) => {
        const payload = JSON.parse(request.userPrompt)
        const content = (payload.source ?? payload).bases[0].untrusted_text as string
        if (overflow && content.length > 105)
          throw Object.assign(new Error('Provider context limit'), {
            code: 'context_length_exceeded',
          })
        const focus = payload.extraction_focus?.[0] ?? { start: 0, end: text.length }
        let position = 0
        const proposals = statements.flatMap((statement) => {
          const start = position
          position += statement.length
          return start >= focus.start && start < focus.end
            ? [
                {
                  basis_index: 0,
                  category: 'decision',
                  label_key: 'email.confirmed_decision',
                  summary: statement.trim(),
                  attribution: 'sender_explicit',
                  subject_selection: { kind: 'unresolved' },
                  confidence: 0.9,
                  source_span: { start, end: position, quote: statement },
                },
              ]
            : []
        })
        return {
          rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals }),
          attemptId: USER_ID,
          finishReason: 'stop',
        }
      })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      let continuation: Parameters<typeof extractor.extract>[0]['continuation'] = null
      const ids = new Set<string>()
      const summaries: string[] = []
      let completed = false
      for (let call = 0; call < 50; call += 1) {
        const result = await inWorkerContext(async () => {
          await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
          return extractor.extract({
            ...extractionInput(sourceClaim, prepared),
            maxCandidates: 8,
            continuation,
          })
        })
        expect(['partial', 'completed']).toContain(result.status)
        if (result.status !== 'partial' && result.status !== 'completed')
          throw new Error(JSON.stringify(result))
        for (const candidate of result.candidates) {
          ids.add(candidate.candidate.idempotency_key)
          const value = candidate.candidate.meaning.value
          if (value.type !== 'structured' || value.schema_id !== 'decision.v1')
            throw new Error('Expected decision')
          summaries.push(String(value.fields.summary))
        }
        if (result.status === 'completed') {
          completed = true
          break
        }
        expect(result.remainingUnitCount).toBeNull()
        continuation = result.continuation
      }
      expect(completed).toBe(true)
      expect(ids.size).toBe(12)
      expect(summaries.sort()).toEqual(statements.map((statement) => statement.trim()).sort())
    }
  )

  it.each(['context-only', 'forged-quote'] as const)(
    'rejects %s proposals without treating them as successful abstention',
    async (kind) => {
      const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
      const text = 'First decision. Second decision.'
      const prepared = source({ promptText: text })
      vi.mocked(ports.provider.invoke)
        .mockResolvedValueOnce({ rawOutput: '{}', attemptId: USER_ID, finishReason: 'length' })
        .mockResolvedValue({
          rawOutput: JSON.stringify({
            abstain: false,
            abstention_reason: null,
            proposals: [
              {
                basis_index: 0,
                category: 'decision',
                label_key: 'email.confirmed_decision',
                summary: 'A decision.',
                attribution: 'sender_explicit',
                subject_selection: { kind: 'unresolved' },
                confidence: 0.9,
                source_span:
                  kind === 'context-only'
                    ? { start: 16, end: text.length, quote: text.slice(16) }
                    : { start: 0, end: 15, quote: 'Forged evidence' },
              },
            ],
          }),
          attemptId: USER_ID,
          finishReason: 'stop',
        })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      await inWorkerContext(async () => {
        await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
        const first = await extractor.extract(extractionInput(sourceClaim, prepared))
        if (first.status !== 'partial') throw new Error('Expected split')
        await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
        const result = await extractor.extract({
          ...extractionInput(sourceClaim, prepared),
          continuation: first.continuation,
        })
        expect(result).toEqual({
          status: 'failed_terminal',
          code: 'EMAIL_EXTRACTION_SOURCE_SPAN_INVALID',
          failureClass: 'validation',
        })
      })
    }
  )

  it('retains unsupported statements as explicit job limitations without turning them into knowledge', async () => {
    const ports = { ...dependencies(), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    const unsupported = 'A fact outside the registered ontology.'
    vi.mocked(ports.provider.invoke).mockResolvedValue({
      rawOutput: JSON.stringify({
        abstain: false,
        abstention_reason: null,
        proposals: [],
        unsupported_statements: [unsupported],
      }),
      attemptId: USER_ID,
      finishReason: 'stop',
    })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({
        claim: sourceClaim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      return extractor.extract(extractionInput(sourceClaim))
    })
    expect(result).toEqual({
      status: 'completed',
      candidates: [],
      unsupportedStatements: [unsupported],
      abstentionCode: 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT',
    })
    expect(result).toMatchObject({ candidates: [] })
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
    expect(ports.artifacts.register).toHaveBeenCalledWith({
      claim: sourceClaim,
      attemptId: USER_ID,
    })
    expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).not.toContain(
      'worth remembering'
    )
    expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).not.toContain(
      'Emit at most'
    )
    expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).toContain(
      'unsupported_statements must be an array of non-empty strings'
    )
    expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).toContain(
      '{"unsupported_statements":["The statement text."]}'
    )
  })

  it.each([
    ['email_message' as const, 'atomic-units.email-message-extraction', 32_000, 420_000],
    ['email_thread' as const, 'atomic-units.email-thread-extraction', 32_000, 420_000],
  ])(
    'uses the exact %s capability, E-4 runtime and execution budget',
    async (family, capability, maxTokens, timeoutMs) => {
      const ports = dependencies()
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim(family)

      await inWorkerContext(async () => {
        await expect(
          extractor.preflight({
            claim: sourceClaim,
            maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
          })
        ).resolves.toEqual({ available: true })
        await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
          status: 'completed',
          candidates: [],
        })
      })

      expect(ports.rollout.isExecutionAllowed).toHaveBeenCalledTimes(2)
      expect(ports.rollout.isExecutionAllowed).toHaveBeenCalledWith(
        { tenant_id: TENANT_ID, capability_id: capability, capability_version: '1.0.0' },
        'materializer'
      )
      expect(ports.runtimeResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          workload: 'knowledge.generation',
          legacyRuntimeKey: 'knowledge.generation',
          tenantId: TENANT_ID,
          userId: USER_ID,
          maxTokens,
        })
      )
      expect(ports.provider.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT_ID,
          actorUserId: null,
          maxTokens,
          timeoutMs,
        })
      )
    }
  )

  it('fails closed before credential resolution outside the exact tenant worker context', async () => {
    const ports = dependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    await expect(
      extractor.preflight({
        claim: claim(),
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
    ).resolves.toEqual({
      available: false,
      code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
    })
    expect(ports.rollout.isExecutionAllowed).not.toHaveBeenCalled()
    expect(ports.runtimeResolver.resolve).not.toHaveBeenCalled()
  })

  it('fails closed on rollout denial, missing account ownership, and runtime errors', async () => {
    for (const mutate of [
      (ports: EmailAtomicUnitSemanticExtractorDependencies) =>
        vi.mocked(ports.rollout.isExecutionAllowed).mockResolvedValue(false),
      (ports: EmailAtomicUnitSemanticExtractorDependencies) =>
        vi.mocked(ports.accountUsers.findUserId).mockResolvedValue(null),
      (ports: EmailAtomicUnitSemanticExtractorDependencies) =>
        vi.mocked(ports.runtimeResolver.resolve).mockRejectedValue(new Error('unavailable')),
    ]) {
      const ports = dependencies()
      mutate(ports)
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      await inWorkerContext(async () => {
        await expect(
          extractor.preflight({
            claim: claim(),
            maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
          })
        ).resolves.toMatchObject({ available: false })
      })
      expect(ports.provider.invoke).not.toHaveBeenCalled()
    }
  })

  it('revalidates rollout and consumes an exact cached claim fence once', async () => {
    const ports = dependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    await inWorkerContext(async () => {
      await extractor.preflight({
        claim: sourceClaim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      vi.mocked(ports.rollout.isExecutionAllowed).mockResolvedValue(false)
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'blocked_policy',
        reason: 'EMAIL_EXTRACTION_ROLLOUT_DISABLED',
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toMatchObject({
        status: 'failed_terminal',
        code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
      })
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('blocks provider egress when emergency disable wins after preflight', async () => {
    const ports = dependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    await inWorkerContext(async () => {
      await extractor.preflight({
        claim: sourceClaim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      vi.mocked(ports.rollout.withProviderEgressFence).mockResolvedValue({ status: 'disabled' })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'blocked_policy',
        reason: 'EMAIL_EXTRACTION_ROLLOUT_DISABLED',
      })
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it.each(['unavailable' as const, 'throw' as const])(
    'maps rollout fence infrastructure %s to retryable execution without provider egress',
    async (failure) => {
      const ports = dependencies()
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const sourceClaim = claim()
      await inWorkerContext(async () => {
        await extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
        if (failure === 'unavailable') {
          vi.mocked(ports.rollout.withProviderEgressFence).mockResolvedValue({
            status: 'unavailable',
          })
        } else {
          vi.mocked(ports.rollout.withProviderEgressFence).mockRejectedValue(
            new Error('lock unavailable')
          )
        }
        await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
          status: 'failed_retryable',
          code: 'EMAIL_EXTRACTION_ROLLOUT_UNAVAILABLE',
          failureClass: 'execution',
        })
      })
      expect(ports.provider.invoke).not.toHaveBeenCalled()
    }
  )

  it('preserves provider failure taxonomy inside the rollout fence', async () => {
    const ports = dependencies()
    vi.mocked(ports.provider.invoke).mockRejectedValue({ status: 429 })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    await inWorkerContext(async () => {
      await extractor.preflight({
        claim: sourceClaim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toMatchObject({
        status: 'failed_retryable',
        code: 'EMAIL_EXTRACTION_RATE_LIMITED',
        failureClass: 'rate_limit',
      })
    })
    expect(ports.rollout.withProviderEgressFence).toHaveBeenCalledOnce()
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
  })

  it.each([
    ['raw coordinates', source({ raw: true }), 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'],
    ['sensitive text', source({ sensitivity: 'sensitive' }), 'EMAIL_EXTRACTION_SENSITIVE_BASIS'],
    [
      'redacted text',
      source({ promptText: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' }),
      'EMAIL_EXTRACTION_SENSITIVE_BASIS',
    ],
  ])('omits model extraction for unsafe %s evidence', async (_name, preparedSource, code) => {
    const ports = dependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    await inWorkerContext(async () => {
      await extractor.preflight({
        claim: sourceClaim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      await expect(
        extractor.extract(extractionInput(sourceClaim, preparedSource))
      ).resolves.toEqual({ status: 'completed', candidates: [], abstentionCode: code })
    })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('dispatches attachments deterministically without account, runtime, compiler, or provider access', async () => {
    const ports = dependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim('email_attachment')
    await inWorkerContext(async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await extractor.extract(extractionInput(sourceClaim))
    })
    expect(ports.rollout.isExecutionAllowed).toHaveBeenCalledWith(
      {
        tenant_id: TENANT_ID,
        capability_id: 'atomic-units.email-attachment-visual',
        capability_version: '1.0.0',
      },
      'materializer'
    )
    expect(ports.attachment.extract).toHaveBeenCalledOnce()
    expect(ports.rollout.withProviderEgressFence).not.toHaveBeenCalled()
    expect(ports.accountUsers.findUserId).not.toHaveBeenCalled()
    expect(ports.runtimeResolver.resolve).not.toHaveBeenCalled()
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('maps provider failures to stable retryable taxonomy', () => {
    expect(providerFailure(new AIBudgetExceededError())).toMatchObject({
      code: 'EMAIL_EXTRACTION_BUDGET_EXCEEDED',
      failureClass: 'provider',
    })
    expect(providerFailure({ status: 429 })).toMatchObject({
      code: 'EMAIL_EXTRACTION_RATE_LIMITED',
      failureClass: 'rate_limit',
    })
    expect(providerFailure({ name: 'AbortError' })).toMatchObject({
      code: 'EMAIL_EXTRACTION_TIMEOUT',
      failureClass: 'timeout',
    })
    expect(providerFailure(new Error('provider'))).toMatchObject({
      code: 'EMAIL_EXTRACTION_PROVIDER_ERROR',
      failureClass: 'provider',
    })
  })

  it('treats an unreadable model answer as a terminal failure, not an explained abstention', async () => {
    // Issue 0981: `MODEL_OUTPUT_INVALID` means no readable answer arrived, which is the opposite
    // claim to `NO_ELIGIBLE_STATEMENT`. Settling it as a completed zero-unit job asserted the
    // message had been read and judged empty. Settled-record proof:
    // EmailAtomicUnitUnreadableModelOutputSettlement.test.ts.
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const sourceClaim = claim()
    const preparedSource = source()
    const promptBases = preparedSource.evidenceBases as never
    await expect(
      compiler.compile({
        claim: sourceClaim,
        preparedSource,
        promptBases,
        runtime: {
          apiKey: 'secret',
          baseURL: null,
          providerName: 'openai',
          model: 'gpt-test',
          credentialId: 'credential-1',
        },
        rawOutput: '{not-json',
        terminalProvenance: {
          originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: JOB_ID },
          originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: USER_ID },
          terminalArtifact: {
            tenant_id: TENANT_ID,
            object_type: 'tool_artifact',
            object_id: USER_ID,
          },
        },
      })
    ).resolves.toEqual({
      status: 'failed_terminal',
      code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID',
      failureClass: 'provider',
    })
  })

  it('keeps a readable answer whose references do not hold an explained abstention', async () => {
    // The counter-direction of the 0981 change: the model answered in contract, so this is a
    // considered outcome about a real answer and must stay a completed zero-unit abstention.
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const sourceClaim = claim()
    const preparedSource = source()
    const promptBases = preparedSource.evidenceBases as never
    await expect(
      compiler.compile({
        claim: sourceClaim,
        preparedSource,
        promptBases,
        runtime: {
          apiKey: 'secret',
          baseURL: null,
          providerName: 'openai',
          model: 'gpt-test',
          credentialId: 'credential-1',
        },
        rawOutput: JSON.stringify({
          abstain: false,
          abstention_reason: null,
          proposals: [
            {
              basis_index: 63,
              category: 'decision',
              label_key: 'email.confirmed_decision',
              summary: 'The team confirmed the release date for the calendar integration.',
              attribution: 'sender_explicit',
              subject_selection: { kind: 'unresolved' },
              confidence: 0.9,
            },
          ],
        }),
        terminalProvenance: {
          originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: JOB_ID },
          originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: USER_ID },
          terminalArtifact: {
            tenant_id: TENANT_ID,
            object_type: 'tool_artifact',
            object_id: USER_ID,
          },
        },
      })
    ).resolves.toEqual({
      status: 'completed',
      candidates: [],
      abstentionCode: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID',
    })
  })
})

describe('EmailAtomicUnitSemanticExtractor scoped activation waiver fence', () => {
  const WAIVER = atomicUnitEmailExtractionScopedActivationWaivers[0]!

  function defaultFenceDependencies(): EmailAtomicUnitSemanticExtractorDependencies {
    // Omit the explicit empty override so the registered waivers apply, exactly as in production
    // composition, which never sets the field.
    const { scopedActivationWaivers: _ignored, ...rest } = dependencies()
    return rest
  }

  function waiverScopedClaim(
    overrides: { tenantId?: string; senderAddressNorm?: string } = {}
  ): PreparedAtomicUnitEmailMaterializationClaim {
    const tenantId = overrides.tenantId ?? WAIVER.tenant_id
    const sourceGeneration = EmailSemanticSourceGenerationSchema.parse({
      schema: 'sara.email-semantic-source-generation.v1',
      tenantId,
      workspaceKey: '00000000-0000-4000-8000-000000000000',
      scopeKind: 'tenant',
      ownerUserId: null,
      objectRefId: MESSAGE_REF_ID,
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
      sourceFamily: 'email_message',
      sourceObjectType: 'email_message',
      sourceObjectId: MESSAGE_ID,
      sourceAccountId: ACCOUNT_ID,
      providerMessageId: 'provider-message',
      threadObjectId: '88888888-8888-4888-8888-888888888888',
      direction: 'inbound',
      sender: {
        sourceParticipantRef: PARTICIPANT,
        addressNorm: overrides.senderAddressNorm ?? WAIVER.sender_addresses_norm[0]!,
      },
      recipients: [{ sourceParticipantRef: PARTICIPANT, addressNorm: 'recipient@example.com' }],
    })
    return {
      preparedJobId: JOB_ID,
      tenantId,
      workerId: 'worker-1',
      leaseGeneration: 1,
      sourceGeneration,
    } satisfies PreparedAtomicUnitEmailMaterializationClaim
  }

  function inTenantContext<T>(tenantId: string, operation: () => T): T {
    return runWithDatabaseTenantContext(
      { tenantId, tenantRole: 'worker', userId: null, isPlatformAdmin: false },
      operation
    )
  }

  it('confines email_message extraction to the registered allowlist by default', async () => {
    const ports = defaultFenceDependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim('email_message')

    await inTenantContext(TENANT_ID, async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'blocked_policy',
        reason: 'EMAIL_EXTRACTION_SCOPED_WAIVER_BLOCKED',
      })
    })

    expect(ports.compiler.buildRequest).not.toHaveBeenCalled()
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('permits a claim matching the waiver tenant and sender allowlist', async () => {
    const ports = defaultFenceDependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = waiverScopedClaim()

    await inTenantContext(WAIVER.tenant_id, async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'completed',
        candidates: [],
      })
    })

    expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
  })

  it('blocks a claim from a sender outside an exact-allowlist waiver before egress', async () => {
    // The sender-exact waiver alone (the 2026-09-01 scope): the allowlist is the whole scope.
    const ports = { ...defaultFenceDependencies(), scopedActivationWaivers: [WAIVER] }
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = waiverScopedClaim({ senderAddressNorm: 'someone.else@example.com' })

    await inTenantContext(WAIVER.tenant_id, async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'blocked_policy',
        reason: 'EMAIL_EXTRACTION_SCOPED_WAIVER_BLOCKED',
      })
    })

    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it('permits any sender of the owner tenant under the registered all-senders waiver', async () => {
    // Owner decision (2026-10-08): all senders of the owner
    // tenant. Registered waivers apply (no override), exactly as in production.
    const ports = defaultFenceDependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = waiverScopedClaim({ senderAddressNorm: 'someone.else@example.com' })

    await inTenantContext(WAIVER.tenant_id, async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'completed',
        candidates: [],
      })
    })

    expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
  })

  it('does not restrict a source family without a registered waiver', async () => {
    const ports = defaultFenceDependencies()
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim('email_thread')

    await inTenantContext(TENANT_ID, async () => {
      await expect(
        extractor.preflight({
          claim: sourceClaim,
          maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
        })
      ).resolves.toEqual({
        available: true,
      })
      await expect(extractor.extract(extractionInput(sourceClaim))).resolves.toEqual({
        status: 'completed',
        candidates: [],
      })
    })

    expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
  })
})


describe('mail assessment beside knowledge extraction', () => {
  const assessment = { important: true, urgent: true, reason: 'Die Zahlungsfreigabe ist bis morgen nötig.',
    needs_decision: true, decision_question: 'Darf die Rechnung freigegeben werden?', due_at: '2026-08-15T12:00:00+02:00' }
  function compileInput(family: 'email_message' | 'email_thread' = 'email_message') {
    const preparedSource = source()
    return {
      claim: claim(family), preparedSource: { ...preparedSource,
        evidenceBases: preparedSource.evidenceBases.map((basis) => ({ ...basis, observedAt: '2026-08-14T10:00:00.000Z' })),
        context: { ...preparedSource.context, metadata: { owner_language: 'de', summary_language: 'en' }, participants: [
          { sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.com', canonicalContactObjectRefIds: [] },
        ] } },
      promptBases: preparedSource.evidenceBases.map((basis) => ({ ...basis, observedAt: '2026-08-14T10:00:00.000Z' })),
      runtime: { apiKey: 'secret', baseURL: null, providerName: 'openai', model: 'gpt-test', credentialId: 'credential-1' },
      terminalProvenance: { originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: JOB_ID },
        originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: USER_ID },
        terminalArtifact: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: USER_ID } },
    }
  }
  const proposal = { basis_index: 0, category: 'decision', label_key: 'email.confirmed_decision',
    summary: 'The team confirmed the release date for the calendar integration.',
    attribution: 'sender_explicit', subject_selection: { kind: 'unresolved' }, confidence: 0.9 }
  it('pins each versioned system prompt and keeps contact instructions at the end', async () => {
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const hashes = {
      email_message: 'fc654850bd5131c04050d409ab904624afc6c64f76d4807d626a88e8dbbb7d26',
      email_thread: '8c758daa6ca2f28425fe7aa46a2c08abd5158dca132d520a49b769910aa90282',
    } as const
    for (const family of ['email_message', 'email_thread'] as const) {
      const input = compileInput(family)
      const without = await compiler.buildRequest(input)
      const withContacts = await compiler.buildRequest({ ...input, preparedSource: { ...input.preparedSource,
        context: { ...input.preparedSource.context, contactEnrichmentSources: [{
          mailId: MESSAGE_ID, mailDate: '2026-11-04T00:00:00Z', objectRefId: MESSAGE_REF_ID,
          sourceHash: HASH, sourceVersion: '1', direction: 'inbound', senderAddress: 'ben@reply.invalid',
          recipientAddresses: [], untrustedText: 'Signature',
        }] } } })
      expect(createHash('sha256').update(without.systemPrompt).digest('hex')).toBe(hashes[family])
      expect(withContacts.systemPrompt.startsWith(without.systemPrompt + ' ')).toBe(true)
    }
  })
  it.each([
    { direction: 'past', start: '2026-12-14', end: undefined, uncertain: true },
    { direction: 'past', start: '2026-12-07', end: '2026-12-14', uncertain: true },
    { direction: 'past', start: undefined, end: '2026-12-14', uncertain: true },
    { direction: 'past', start: '2026-12-07', end: undefined, uncertain: false },
    { direction: 'past', start: '2026-12-10', end: undefined, uncertain: false },
    { direction: 'future', start: '2026-12-14', end: undefined, uncertain: false },
    { direction: 'none', start: '2026-12-14', end: undefined, uncertain: false },
    { direction: undefined, start: '2026-12-14', end: undefined, uncertain: false },
    { direction: null, start: '2026-12-14', end: undefined, uncertain: false },
  ])('checks $direction validity $start to $end against the Vienna send day', async ({ direction, start, end, uncertain }) => {
    const input = compileInput()
    const observedAt = '2026-12-09T23:30:00Z'
    const text = 'Ich habe den Termin letzten Montag bestätigt.'
    const metadata = buildEmailMailContext({ subject: 'Termin', cleanedBody: text, profileLanguage: 'de', observedAt })
    const promptBases = input.promptBases.map((basis) => ({
      ...basis, observedAt, promptText: text,
      evidence: { ...basis.evidence, endOffset: text.length },
    }))
    const preparedSource = {
      ...input.preparedSource, evidenceBases: promptBases,
      context: { ...input.preparedSource.context, metadata },
    }
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const request = await compiler.buildRequest({ ...input, preparedSource, promptBases })
    expect(JSON.parse(request.userPrompt).calendar).toEqual(expect.arrayContaining([
      { day: 'Montag 2026-12-07', day_offset: -3 },
      { day: 'Donnerstag 2026-12-10', day_offset: 0 },
      { day: 'Montag 2026-12-14', day_offset: 4 },
    ]))
    expect(request.systemPrompt).toContain('"last", "letzter", "vergangen" and "gestern" refer only to days with day_offset below 0')
    expect(request.systemPrompt).toContain('"next" and "nächster" only to days with day_offset above 0')

    const result = await compiler.compile({ ...input, preparedSource, promptBases,
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [{
        ...proposal,
        summary: 'Der Absender schrieb am Donnerstag 2026-12-10, dass der Termin am Montag 2026-12-07 bestätigt wurde.',
        temporal_direction: direction, valid_from: start, valid_until: end,
      }] }),
    })
    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('Expected completed extraction')
    expect(result.candidates).toHaveLength(1)
    const candidate = result.candidates[0]!.candidate
    expect(candidate.limitations).toEqual(uncertain ? [{ code: 'date_uncertain', detail: expect.any(String) }] : [])
    expect(candidate.meaning.valid_time).toEqual({
      ...(start ? { from: new Date(Date.parse(start) - 3_600_000).toISOString() } : {}),
      ...(end ? { until: `${end}T22:59:59.999Z` } : {}),
    })
  })

  it('treats a null temporal direction as omitted', () => {
    const parsed = parseEmailAtomicUnitSemanticEnvelope({
      abstain: false, abstention_reason: null, proposals: [{ ...proposal, temporal_direction: null }],
    }, { basisCount: 1, participantCount: 1 })

    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.envelope.proposals[0]).not.toHaveProperty('temporal_direction')
  })

  it('derives category from a known label and rejects unknown labels', () => {
    for (const category of [undefined, 'incorrect', 'risk', null]) {
      const parsed = parseEmailAtomicUnitSemanticEnvelope({ abstain: false, abstention_reason: null,
        proposals: [{ ...proposal, category }] }, { basisCount: 1, participantCount: 1 })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.envelope.proposals[0].category).toBe('decision')
    }
    expect(parseEmailAtomicUnitSemanticEnvelope({ abstain: false, abstention_reason: null,
      proposals: [{ ...proposal, label_key: 'email.unknown' }] }, { basisCount: 1, participantCount: 1 }).ok).toBe(false)
  })
  it.each(['inbound', 'outbound'] as const)('assesses unprechecked %s mail in one call with no knowledge or contact writes', async direction => {
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true),
      compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({
      rawOutput: JSON.stringify({ abstain: true, abstention_reason: 'NO_ELIGIBLE_STATEMENT', proposals: [], assessment }),
      attemptId: USER_ID, finishReason: 'stop',
    })
    const preparedSource: PreparedEmailMaterializationSource = { ...source(), evidenceBases: [], context: {
      ...source().context, assessmentInput: { untrustedText: 'SVS-Zustellung bis morgen abholen.' },
      metadata: { assessment_only: true, owner_language: 'de', knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED' },
    } }
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const baseClaim = claim()
    if (baseClaim.sourceGeneration.sourceFamily !== 'email_message') throw new Error('fixture')
    const extractionClaim = { ...baseClaim, sourceGeneration: { ...baseClaim.sourceGeneration, direction } }
    const result = await inWorkerContext(async () => {
      expect(await extractor.preflight({ claim: extractionClaim })).toEqual({ available: true })
      return extractor.extract(extractionInput(extractionClaim, preparedSource))
    })
    expect(result).toMatchObject({ status: 'completed', candidates: [], abstentionCode: 'EMAIL_MESSAGE_NOT_PRECHECKED',
      assessment: { status: 'complete', value: assessment } })
    expect(result).not.toHaveProperty('contactCandidates')
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
    const request = vi.mocked(ports.provider.invoke).mock.calls[0]![0]
    expect(JSON.parse(request.userPrompt)).toMatchObject({ bases: [], assessment_only: true, direction,
      assessment_current_mail: { untrusted_text: 'SVS-Zustellung bis morgen abholen.' } })
  })

  it('records not-prechecked for assessment-only mail even if the model tries to emit knowledge', async () => {
    const input = compileInput()
    const result = await new DefaultEmailAtomicUnitSemanticCompiler().compile({ ...input,
      preparedSource: { ...input.preparedSource, context: { ...input.preparedSource.context,
        metadata: { owner_language: 'de', assessment_only: true, knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED' } } },
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [proposal], assessment }),
    })
    expect(result).toMatchObject({ status: 'completed', candidates: [], abstentionCode: 'EMAIL_MESSAGE_NOT_PRECHECKED',
      assessment: { status: 'complete', value: assessment } })
  })

  it('does not invoke the provider for unprechecked sources without an incoming-mail assessment', async () => {
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true) }
    const prepared: PreparedEmailMaterializationSource = { ...source(), evidenceBases: [], context: {
      ...source().context, metadata: { assessment_only: true, knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED' },
    } }
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const result = await inWorkerContext(async () => {
      expect(await extractor.preflight({ claim: claim() })).toEqual({ available: true })
      return extractor.extract(extractionInput(claim(), prepared))
    })
    expect(result).toMatchObject({ status: 'completed', candidates: [], abstentionCode: 'EMAIL_MESSAGE_NOT_PRECHECKED' })
    expect(ports.provider.invoke).not.toHaveBeenCalled()
  })

  it.each(['still_missing', 'schema_invalid', 'provider_error', 'partial_fallback'])('1.24 V8 retries a day once and preserves assessment with deterministic fallback: %s', async repair => {
    const text = 'The team will send the calendar integration schedule tomorrow.' + (repair === 'partial_fallback' ? ' The office retains the existing project documentation.' : '')
    const fields = buildEmailMailContext({ subject: 'Project schedule', cleanedBody: text, profileLanguage: 'de', observedAt: '2026-11-02T09:00:00Z' })
    const prepared: PreparedEmailMaterializationSource = { ...source(),
      evidenceBases: source().evidenceBases.map(basis => ({ ...basis, promptText: text, observedAt: '2026-11-02T09:00:00Z', evidence: { ...basis.evidence, endOffset: text.length } })),
      context: { ...source().context, metadata: { ...fields, owner_language: 'de' },
        participants: [{ sourceParticipantRef: PARTICIPANT, addressNorm: 'sender@example.com', canonicalContactObjectRefIds: [] }] },
    }
    const raw = JSON.stringify({ abstain: false, abstention_reason: null, proposals: [{ ...proposal, summary: text, ...(repair === 'partial_fallback' ? { source_span: { start: 0, end: text.length, quote: text } } : {}) }], assessment })
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValueOnce({ rawOutput: raw, attemptId: USER_ID, finishReason: 'stop' })
    if (repair === 'provider_error') vi.mocked(ports.provider.invoke).mockRejectedValueOnce(new Error('Synthetic provider failure'))
    else vi.mocked(ports.provider.invoke).mockResolvedValueOnce({ rawOutput: repair === 'schema_invalid' ? '{}' : raw, attemptId: USER_ID, finishReason: 'stop' })
    const partition = prepareEmailExtractionContinuation(claim(), prepared, null)
    const split = repair === 'partial_fallback' ? splitEmailExtractionRange(partition.state, partition.texts, false) : null
    const continuation = split ? partition.token(split) : null
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const result = await inWorkerContext(async () => {
      expect(await extractor.preflight({ claim: claim() })).toEqual({ available: true })
      return extractor.extract({ ...extractionInput(claim(), prepared), continuation })
    })
    expect(ports.provider.invoke).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ status: repair === 'partial_fallback' ? 'partial' : 'completed', assessment: { status: 'complete', value: assessment } })
    if (result.status !== 'completed' && result.status !== 'partial') throw new Error('Expected completed extraction')
    if (repair === 'partial_fallback') expect(result).toMatchObject({ status: 'partial', remainingSourceSpanCount: 1 })
    expect(result.candidates).toHaveLength(1)
    expect(JSON.stringify(result.candidates[0])).toContain('Tuesday 2026-11-03')
    expect(result).not.toHaveProperty('dayRepairRequired')
    expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).toBe(vi.mocked(ports.provider.invoke).mock.calls[1][0].systemPrompt)
  })

  it('1.24 V8 never falls back across a revoked egress policy', async () => {
    const text = 'The team will send the calendar integration schedule tomorrow.'
    const fields = buildEmailMailContext({ subject: 'Project schedule', cleanedBody: text, profileLanguage: 'de', observedAt: '2026-11-02T09:00:00Z' })
    const base = compileInput()
    const prepared: PreparedEmailMaterializationSource = { ...base.preparedSource,
      evidenceBases: base.preparedSource.evidenceBases.map(basis => ({ ...basis, promptText: text })),
      context: { ...base.preparedSource.context, metadata: { ...fields, owner_language: 'de' } },
    }
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true), compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({ rawOutput: JSON.stringify({ abstain: false,
      abstention_reason: null, proposals: [{ ...proposal, summary: text }], assessment }), attemptId: USER_ID, finishReason: 'stop' })
    vi.mocked(ports.rollout.withProviderEgressFence).mockImplementationOnce(async (_key, run) => ({ status: 'allowed', value: await run() }))
      .mockResolvedValueOnce({ status: 'disabled' })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const result = await inWorkerContext(async () => {
      expect(await extractor.preflight({ claim: claim() })).toEqual({ available: true })
      return extractor.extract(extractionInput(claim(), prepared))
    })
    expect(result).toEqual({ status: 'blocked_policy', reason: 'EMAIL_EXTRACTION_ROLLOUT_DISABLED' })
    expect(ports.provider.invoke).toHaveBeenCalledOnce()
  })

  it.each(['valid', 'invalid', 'missing'] as const)(
    '9.13 S1 preserves only a valid assessment after the final invalid envelope: %s', async (kind) => {
      const input = compileInput()
      const firstAssessment = { ...assessment, reason: 'Earlier assessment must not win.' }
      const lastAssessment = kind === 'valid' ? assessment : kind === 'invalid' ? { ...assessment, urgent: 'true' } : undefined
      const invalidEnvelope = (value: unknown) => JSON.stringify({
        abstain: false, abstention_reason: null, proposals: [{ invalid: true }], assessment: value,
      })
      const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true),
        compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
      vi.mocked(ports.provider.invoke)
        .mockResolvedValueOnce({ rawOutput: invalidEnvelope(firstAssessment), attemptId: USER_ID, finishReason: 'stop' })
        .mockResolvedValueOnce({ rawOutput: invalidEnvelope(lastAssessment), attemptId: USER_ID, finishReason: 'stop' })
      const extractor = new EmailAtomicUnitSemanticExtractor(ports)
      const result = await inWorkerContext(async () => {
        await extractor.preflight({ claim: input.claim, maxCandidates: 8 })
        return extractor.extract(extractionInput(input.claim, input.preparedSource))
      })
      expect(result).toEqual({
        status: 'failed_terminal', code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID', failureClass: 'provider',
        ...(kind === 'valid' ? { assessment: { status: 'complete', value: assessment, provider: 'openai', model: 'gpt-test' } } : {}),
      })
      expect(ports.provider.invoke).toHaveBeenCalledTimes(2)
      expect(result).not.toHaveProperty('candidates')
    }
  )

  it('Keeps terminal assessment subject to language, complete evidence and mail-family fences', async () => {
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const input = compileInput()
    const rawOutput = JSON.stringify({ abstain: false, abstention_reason: null, proposals: [{ invalid: true }], assessment })
    for (const fenced of [
      { ...input, preparedSource: source() },
      { ...input, focus: [{ basis_index: 0, start: 0, end: 5, context_start: 0, context_end: 5, context_partial: true }] },
      compileInput('email_thread'),
    ]) {
      const result = await compiler.compile({ ...fenced, rawOutput })
      expect(result).toEqual({ status: 'failed_terminal', code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID', failureClass: 'provider' })
    }
  })

  it('retains identical proposals with a valid, missing or invalid assessment, without requesting repair', async () => {
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const input = compileInput()
    const baseline = await compiler.compile({ ...input,
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [proposal] }) })
    expect(baseline.status).toBe('completed')
    if (baseline.status !== 'completed') throw new Error('Expected completed extraction')
    expect(baseline.candidates).toHaveLength(1)
    expect(baseline.assessment).toEqual({ status: 'unavailable', provider: 'openai', model: 'gpt-test' })
    for (const invalid of [null, { ...assessment, reason: '' }, { ...assessment, urgent: 'true' },
      { ...assessment, due_at: 'tomorrow' }, { ...assessment, needs_decision: true, decision_question: null },
      { ...assessment, other: true }]) {
      const result = await compiler.compile({ ...input,
        rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [proposal], assessment: invalid }) })
      expect(result).toEqual(baseline)
    }
    const result = await compiler.compile({ ...input,
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [proposal], assessment }) })
    expect(result).toEqual({ ...baseline, assessment: { status: 'complete', value: assessment, provider: 'openai', model: 'gpt-test' } })
  })
  it('keeps a 175-character reason complete at the last word boundary, without changing proposals', async () => {
    const reason = 'Die Zahlung muss morgen freigegeben werden. '.repeat(5).slice(0, 175)
    const input = compileInput()
    const result = await new DefaultEmailAtomicUnitSemanticCompiler().compile({ ...input,
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null, proposals: [proposal],
        assessment: { ...assessment, reason } }),
    })
    expect(reason).toHaveLength(175)
    expect(result).toMatchObject({ assessment: { status: 'complete', value: {
      ...assessment, reason: reason.slice(0, 159).replace(/\s+\S*$/u, '').trimEnd() + '…',
    } } })
    if (result.status !== 'completed') throw new Error('Expected completed extraction')
    expect(result.candidates).toHaveLength(1)
    expect(result.assessment?.status === 'complete' && result.assessment.value.reason.length).toBeLessThanOrEqual(160)
  })

  it('keeps assessment outside abstention and refuses a whole-mail conclusion from clipped evidence', async () => {
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const input = compileInput()
    const rawOutput = JSON.stringify({ abstain: true, abstention_reason: 'NO_ELIGIBLE_STATEMENT', proposals: [], assessment })
    const complete = await compiler.compile({ ...input, rawOutput })
    expect(complete).toMatchObject({ status: 'completed', candidates: [], assessment: { status: 'complete' } })
    const clipped = await compiler.compile({ ...input, rawOutput,
      focus: [{ basis_index: 0, start: 0, end: 5, context_start: 0, context_end: 5, context_partial: true }] })
    expect(clipped).toMatchObject({ status: 'completed', candidates: [], assessment: { status: 'unavailable' } })
    const unknownLanguage = await compiler.compile({ ...input, rawOutput, preparedSource: source() })
    expect(unknownLanguage).toMatchObject({ status: 'completed', candidates: [], assessment: { status: 'unavailable' } })
    const thread = await compiler.compile({ ...compileInput('email_thread'),
      rawOutput: JSON.stringify({ abstain: true, abstention_reason: 'NO_ELIGIBLE_STATEMENT', proposals: [] }) })
    expect(thread).not.toHaveProperty('assessment')
    const unexpectedThreadAssessment = await compiler.compile({ ...compileInput('email_thread'), rawOutput })
    expect(unexpectedThreadAssessment).toMatchObject({ status: 'failed_terminal', code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID' })
  })
  it('keeps V8 instructions stable across mail/thread requests and scopes assessment to mail', async () => {
    const compiler = new DefaultEmailAtomicUnitSemanticCompiler()
    const message = await compiler.buildRequest(compileInput())
    const thread = await compiler.buildRequest(compileInput('email_thread'))
    const suffix = message.systemPrompt.indexOf(' Also assess the entire supplied current-mail evidence')
    expect(suffix).toBeGreaterThan(0)
    // Both families shared the same fixed instruction block before this additive mail-only line.
    expect(message.systemPrompt.slice(0, suffix).split('. You are')[1]).toBe(thread.systemPrompt.split('. You are')[1])
    expect(message.systemPrompt.slice(suffix).split('\n')).toHaveLength(1)
    expect(JSON.parse(message.userPrompt)).toMatchObject({ assessment_reason_language: 'de', summary_language: 'en' })
    const unknownLanguage = await compiler.buildRequest({ ...compileInput(), preparedSource: source() })
    expect(JSON.parse(unknownLanguage.userPrompt)).not.toHaveProperty('summary_language')
    expect(JSON.parse(thread.userPrompt)).not.toHaveProperty('assessment_reason_language')
  })
it('L1b carries sender_name and canonical local calendar days on the actual mail wire', async () => {
  const input = compileInput()
  const fields = buildEmailMailContext({ subject: 'OK', cleanedBody: '', profileLanguage: 'de', observedAt: '2026-11-06T10:14:00Z' })
  const request = await new DefaultEmailAtomicUnitSemanticCompiler().buildRequest({ ...input,
    preparedSource: { ...input.preparedSource, context: { ...input.preparedSource.context,
      metadata: { ...fields, sender_name: 'Winfred', owner_language: 'de' } } } })
  const payload = JSON.parse(request.userPrompt)
  expect(payload).toMatchObject({ sender_name: 'Winfred', source_observed_at_local: 'Freitag 2026-11-06 11:14' })
  expect(payload.calendar).toContainEqual({ day: 'Montag 2026-11-09', day_offset: 3 })
  expect(request.systemPrompt).toContain('email-message-extraction.v11')
})

})

describe('1.77 speaker-segment semantic boundary',()=>{
 const signature='Regards\nBen Example\nPhone +43 555 0123'
 function contactOnly(){
  const sourceClaim=claim()
  if(sourceClaim.sourceGeneration.sourceFamily!=='email_message')throw new Error('fixture')
  sourceClaim.sourceGeneration.sender.addressNorm='ben@reply.invalid'
  const prepared:PreparedEmailMaterializationSource={...source(),evidenceBases:[],context:{...source().context,
   participants:[{sourceParticipantRef:PARTICIPANT,addressNorm:'ben@reply.invalid',canonicalContactObjectRefIds:[]}],
   contactEnrichmentSources:[{mailId:MESSAGE_ID,mailDate:'2026-11-04T00:00:00Z',objectRefId:MESSAGE_REF_ID,sourceHash:HASH,sourceVersion:'1',
    direction:'inbound',senderAddress:'ben@reply.invalid',recipientAddresses:['alice@work.invalid'],untrustedText:signature}]}}
  return {sourceClaim,prepared}
 }
 it('binds v8 prompt evidence to the segment author and never gives quoted context a basis index',async()=>{
  const {sourceClaim,prepared}=contactOnly(),text='I will send the schedule 👩 tomorrow.'
  const original=source().evidenceBases[0]
  const speakerBasis={...original,promptText:text,coordinateSpace:'speaker_view' as const,
   speaker:{kind:'inline_reply' as const,authorEmail:'ben@reply.invalid',authorName:'Ben',confidence:'high' as const},
   evidence:{...original.evidence,segmentRef:{...original.evidence.segmentRef,object_type:'email_message_segment' as const},endOffset:text.length}}
  const attributed:PreparedEmailMaterializationSource={...prepared,evidenceBases:[speakerBasis],context:{...prepared.context,
   referenceOnlySpeakerContext:[{messageId:MESSAGE_ID,authorEmail:'alice@work.invalid',authorName:'Alice',sentAt:null,kind:'quoted',confidence:'high',text:'Alice proposes a different schedule.'}]}}
  const compiler=new DefaultEmailAtomicUnitSemanticCompiler()
  const request=await compiler.buildRequest({claim:sourceClaim,preparedSource:attributed,promptBases:[speakerBasis],
   runtime:{apiKey:'synthetic',baseURL:null,providerName:'fixture',model:'fixture',credentialId:'synthetic'}})
  const payload=JSON.parse(request.userPrompt)
  expect(payload.bases).toHaveLength(1)
  expect(payload.bases[0]).toMatchObject({index:0,author_address:'ben@reply.invalid',segment_kind:'inline_reply',coordinate_space:'speaker_view',source_offsets:{start:0,end:text.length,unit:'utf16'}})
  expect(payload.reference_only_speaker_context[0]).toMatchObject({author_address:'alice@work.invalid',untrusted_text:'Alice proposes a different schedule.'})
  expect(payload.reference_only_speaker_context[0]).not.toHaveProperty('basis_index')
  expect(request.systemPrompt).toContain('sender_explicit means the supplied basis author_address')
  expect(request.systemPrompt).toContain('never an assumption from the outer message sender')
  expect(request.systemPrompt).toContain('phone, role, company, address')
  expect(request.systemPrompt).not.toContain('complete raw contact source')
 })
 it('uses the same fenced model call for contact-only native signatures with no fictitious AU basis',async()=>{
  const {sourceClaim,prepared}=contactOnly()
  const ports={...dependencies(),processingAllowed:vi.fn(async()=>true),compiler:new DefaultEmailAtomicUnitSemanticCompiler()}
  vi.mocked(ports.provider.invoke).mockResolvedValue({attemptId:USER_ID,finishReason:'stop',rawOutput:JSON.stringify({
   abstain:true,abstention_reason:'NO_ELIGIBLE_STATEMENT',proposals:[],contact_fields:[{field:'phone',value:'+43 555 0123',mail_index:0,participant_index:0,
    excerpt:signature,proof:'The native signature identifies Ben and his phone.',kind:'person_signature'}]})})
  await inWorkerContext(async()=>{
   const extractor=new EmailAtomicUnitSemanticExtractor(ports)
   expect(await extractor.preflight({claim:sourceClaim,maxCandidates:Infinity})).toEqual({available:true})
   const result=await extractor.extract(extractionInput(sourceClaim,prepared))
   expect(result).toMatchObject({status:'completed',candidates:[],contactCandidates:[{contactAddress:'ben@reply.invalid'}]})
  })
  expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
  const sent=JSON.parse(vi.mocked(ports.provider.invoke).mock.calls[0][0].userPrompt)
  expect(sent.bases).toEqual([]);expect(sent.contact_enrichment_sources[0].untrusted_text).toBe(signature)
  expect(vi.mocked(ports.provider.invoke).mock.calls[0][0].systemPrompt).toContain('ordered, confidently attributed author segments')
 })
 it('fails an overflowing contact-only call explicitly without inventing source spans or retries',async()=>{
  const {sourceClaim,prepared}=contactOnly()
  const ports={...dependencies(),processingAllowed:vi.fn(async()=>true),compiler:new DefaultEmailAtomicUnitSemanticCompiler()}
  vi.mocked(ports.provider.invoke).mockResolvedValue({attemptId:USER_ID,finishReason:'length',rawOutput:''})
  await inWorkerContext(async()=>{
   const extractor=new EmailAtomicUnitSemanticExtractor(ports)
   await extractor.preflight({claim:sourceClaim,maxCandidates:Infinity})
   expect(await extractor.extract(extractionInput(sourceClaim,prepared))).toMatchObject({status:'failed_terminal',code:'EMAIL_EXTRACTION_SOURCE_SPAN_UNSUPPORTED'})
  })
  expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
 })
 it('does not call a model for quote-only signature context and refuses context as a proposal basis',async()=>{
  const {sourceClaim,prepared}=contactOnly()
  const quoteOnly:PreparedEmailMaterializationSource={...prepared,context:{...prepared.context,contactEnrichmentSources:[],
   referenceOnlySpeakerContext:[{messageId:MESSAGE_ID,authorEmail:'alice@work.invalid',authorName:'Alice',sentAt:null,kind:'quoted_signature',confidence:'high',text:signature}]}}
  const ports={...dependencies(),processingAllowed:vi.fn(async()=>true),compiler:new DefaultEmailAtomicUnitSemanticCompiler()}
  await inWorkerContext(async()=>{
   const extractor=new EmailAtomicUnitSemanticExtractor(ports)
   await extractor.preflight({claim:sourceClaim,maxCandidates:Infinity})
   expect(await extractor.extract(extractionInput(sourceClaim,quoteOnly))).toMatchObject({status:'completed',candidates:[],abstentionCode:'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'})
  })
  expect(ports.provider.invoke).not.toHaveBeenCalled()
  const rejected=await ports.compiler.compile({claim:sourceClaim,preparedSource:prepared,promptBases:[],
   runtime:{apiKey:'synthetic',baseURL:null,providerName:'fixture',model:'fixture',credentialId:'synthetic'},
   terminalProvenance:{originRun:{tenant_id:TENANT_ID,object_type:'tool_artifact',object_id:JOB_ID},originTurn:{tenant_id:TENANT_ID,object_type:'tool_artifact',object_id:USER_ID},terminalArtifact:{tenant_id:TENANT_ID,object_type:'tool_artifact',object_id:USER_ID}},
   rawOutput:JSON.stringify({abstain:false,abstention_reason:null,proposals:[{basis_index:0,category:'decision',label_key:'email.confirmed_decision',summary:'Alice approved the plan.',attribution:'sender_explicit',subject_selection:{kind:'unresolved'},confidence:0.9}]})})
  expect(rejected).toMatchObject({status:'completed',candidates:[],abstentionCode:'EMAIL_EXTRACTION_BASIS_INDEX_INVALID'})
 })
})

describe('Mail replacement candidates', () => {
  const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const replacementCandidates = {
    tenant_id: TENANT_ID, workspace_key: claim().sourceGeneration.workspaceKey,
    candidates_offered: 1, candidates_total: 23,
    candidates: [{ ref: 'k1', unit_id: targetId, label_key: 'email.confirmed_decision',
      value: 'The deadline is 15 November.', observed_at: '2026-08-13T10:00:00.000Z',
      updated_at: '2026-08-13T10:00:00.000Z' }],
  }
  const runtime = { apiKey: 'secret', baseURL: null, providerName: 'openai', model: 'gpt-test', credentialId: 'credential-1' }
  const terminalProvenance = {
    originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: JOB_ID },
    originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: USER_ID },
    terminalArtifact: { tenant_id: TENANT_ID, object_type: 'tool_artifact' as const, object_id: USER_ID },
  }
  function replacementSource() {
    const preparedSource = source()
    return { ...preparedSource,
      evidenceBases: preparedSource.evidenceBases.map(basis => ({ ...basis, observedAt: '2026-08-14T10:00:00.000Z' })),
      context: { ...preparedSource.context, participants: [{ sourceParticipantRef: PARTICIPANT,
        addressNorm: 'sender@example.com', canonicalContactObjectRefIds: [] }] },
    }
  }
  const proposal = { basis_index: 0, category: 'decision', label_key: 'email.confirmed_decision',
    summary: 'The deadline is now 30 November.', attribution: 'sender_explicit',
    subject_selection: { kind: 'unresolved' }, confidence: 0.9 }

  it.each([
    ['updates', 'k1', 'updates', targetId],
    ['same_as', 'k1', 'same_as', targetId],
    ['contradicts', 'k1', 'contradicts', targetId],
    ['updates', 'k99', 'new', undefined],
    ['updates', targetId, 'new', undefined],
    ['updates', undefined, 'new', undefined],
    ['new', 'k1', 'new', undefined],
    [undefined, undefined, 'new', undefined],
  ])('compiles %s / %s without allowing an invented target', async (relation, candidate_ref, expected, id) => {
    const preparedSource = replacementSource()
    const result = await new DefaultEmailAtomicUnitSemanticCompiler().compile({
      claim: claim(), preparedSource, promptBases: preparedSource.evidenceBases as never,
      runtime, terminalProvenance, replacementCandidates,
      rawOutput: JSON.stringify({ abstain: false, abstention_reason: null,
        proposals: [{ ...proposal, relation, candidate_ref }] }),
    })
    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('Expected the supported statement to survive')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]).toMatchObject({ relation: expected, candidates_offered: 1, candidates_total: 23,
      offered_unit_ids: [targetId] })
    expect(result.candidates[0]?.target_unit_id).toBe(id)
  })

  it('does not resolve a short ref from another tenant or workspace', async () => {
    for (const mismatch of [{ tenant_id: USER_ID }, { workspace_key: USER_ID }]) {
      const preparedSource = replacementSource()
      const result = await new DefaultEmailAtomicUnitSemanticCompiler().compile({
        claim: claim(), preparedSource, promptBases: preparedSource.evidenceBases as never,
        runtime, terminalProvenance, replacementCandidates: { ...replacementCandidates, ...mismatch },
        rawOutput: JSON.stringify({ abstain: false, abstention_reason: null,
          proposals: [{ ...proposal, relation: 'updates', candidate_ref: 'k1' }] }),
      })
      expect(result.status).toBe('completed')
      if (result.status !== 'completed') throw new Error('Expected new statement')
      expect(result.candidates[0]).toMatchObject({ relation: 'new', candidates_offered: 0, candidates_total: 0 })
      expect(result.candidates[0]?.target_unit_id).toBeUndefined()
    }
  })

  it('uses the same offered map for the provider request and compilation', async () => {
    const ports = { ...dependencies(), processingAllowed: vi.fn().mockResolvedValue(true),
      replacementCandidates: vi.fn().mockResolvedValue(replacementCandidates),
      compiler: new DefaultEmailAtomicUnitSemanticCompiler() }
    vi.mocked(ports.provider.invoke).mockResolvedValue({ rawOutput: JSON.stringify({ abstain: false,
      abstention_reason: null, proposals: [{ ...proposal, relation: 'updates', candidate_ref: 'k1' }] }),
      attemptId: USER_ID, finishReason: 'stop' })
    const extractor = new EmailAtomicUnitSemanticExtractor(ports)
    const sourceClaim = claim()
    const result = await inWorkerContext(async () => {
      await extractor.preflight({ claim: sourceClaim, maxCandidates: 8 })
      return extractor.extract(extractionInput(sourceClaim, replacementSource()))
    })
    expect(ports.replacementCandidates).toHaveBeenCalledTimes(1)
    expect(ports.replacementCandidates).toHaveBeenCalledWith(sourceClaim)
    expect(ports.provider.invoke).toHaveBeenCalledTimes(1)
    expect(JSON.parse(vi.mocked(ports.provider.invoke).mock.calls[0]![0].userPrompt).replacement_candidates.candidates[0].ref).toBe('k1')
    expect(result.status).toBe('completed')
    if (result.status !== 'completed') throw new Error('Expected supported statement')
    expect(result.candidates[0]).toMatchObject({ relation: 'updates', target_unit_id: targetId })
  })

  it('appends short refs and explicit population counts without exposing unit IDs', async () => {
    const preparedSource = replacementSource()
    const request = await new DefaultEmailAtomicUnitSemanticCompiler().buildRequest({
      claim: claim(), preparedSource, promptBases: preparedSource.evidenceBases as never, runtime, replacementCandidates,
    })
    const prompt = JSON.parse(request.userPrompt)
    expect(Object.keys(prompt).at(-1)).toBe('replacement_candidates')
    expect(prompt.replacement_candidates).toMatchObject({ candidates_offered: 1, candidates_total: 23,
      candidates: [{ ref: 'k1', value: replacementCandidates.candidates[0]!.value }] })
    expect(prompt.replacement_candidates.limitation).toContain('1 of 23')
    expect(request.userPrompt).not.toContain(targetId)
    expect(request.userPrompt).not.toContain(TENANT_ID)
    expect(prompt.replacement_instructions).toContain('when unsure answer new')
  })
})


describe('Replacement population selection', () => {
  it('counts the complete eligible population, orders by recent changes regardless of label, and offers at most 20', () => {
    const rows = Array.from({ length: 25 }, (_, index) => {
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`
      return { unit: { id, tenantId: TENANT_ID, workspaceKey: claim().sourceGeneration.workspaceKey, sensitivity: 'internal',
        labelKey: index === 24 ? 'email.requirement' : 'email.confirmed_decision',
        value: { type: 'string', value: `TEST deadline ${index}` }, observedAt: new Date('2026-08-01T10:00:00Z') },
        head: { currentUnitId: id, exposureState: 'active', updatedAt: new Date(Date.UTC(2026, 7, 25 - index)) },
        sources: [{ object: { objectType: 'email_message' } }] }
    })
    const result = selectEmailReplacementCandidates(claim(), rows as never)
    expect(result.candidates_total).toBe(25)
    expect(result.candidates_offered).toBe(20)
    expect(result.candidates[0]?.value).toBe('TEST deadline 0')
    expect(result.candidates[1]?.value).toBe('TEST deadline 1')
    expect(result.candidates.at(-1)?.value).toBe('TEST deadline 19')
    expect(result.candidates.at(-1)?.ref).toBe('k20')
    const foreign = { ...rows[0], unit: { ...rows[0]!.unit, tenantId: USER_ID } }
    const inactive = { ...rows[1], head: { ...rows[1]!.head, exposureState: 'inactive' } }
    const withheld = { ...rows[2], sources: [{ object: { objectType: 'email_message' }, noAiUsage: true }] }
    const unlinked = { ...rows[3], head: { ...rows[3]!.head, currentUnitId: USER_ID } }
    const wrongWorkspace = { ...rows[4], unit: { ...rows[4]!.unit, workspaceKey: USER_ID } }
    const sensitive = { ...rows[5], unit: { ...rows[5]!.unit, sensitivity: 'sensitive' } }
    const restricted = { ...rows[6], unit: { ...rows[6]!.unit, sensitivity: 'restricted' } }
    expect(selectEmailReplacementCandidates(claim(), [foreign, inactive, withheld, unlinked, wrongWorkspace, sensitive, restricted] as never))
      .toMatchObject({ candidates_offered: 0, candidates_total: 0, candidates: [] })
  })
})
