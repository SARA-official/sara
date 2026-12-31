import { beforeEach, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'

const ports = vi.hoisted(() => ({ labels: vi.fn(), read: vi.fn(), register: vi.fn(), writer: vi.fn(), validate: vi.fn(),
  authority: vi.fn(), mail: vi.fn(), lockMail: vi.fn(), historical: vi.fn(), learning: vi.fn() }))

vi.mock('./ChatAtomicUnitSourceRegistrationService', () => ({
  readRunningToolArtifact: ports.read, registerRunningToolArtifact: ports.register,
  registerRunningRunSource: ports.writer, registerKnowledgeThreadSubject: vi.fn(async () => {}),
  createChatAtomicUnitSourceRegistrationService: () => ({}),
  RunToolArtifactSourceUnavailableError: class extends Error {
    mailSourceReason?: string
    constructor(message: string, mailSourceReason?: string) { super(message); this.mailSourceReason = mailSourceReason }
  },
}))
vi.mock('../atomic-units/KnowledgeRunAuthority', () => ({ requireKnowledgeRunAuthority: ports.authority }))
vi.mock('./memory-pass/ChatMemoryPassAuthority', () => ({ requireChatMemoryPassAuthority: vi.fn(), readMemoryPassOwnerSource: vi.fn() }))
vi.mock('./memory-pass/ChatMemoryPassExternalSource', () => ({ authorizeHistoricalToolArtifact: ports.historical }))
vi.mock('./ProactiveMailEvidence', async original => ({ ...await original<any>(),
  readProactiveMailEvidence: ports.mail, revalidateProactiveMailSource: ports.lockMail }))
vi.mock('../atomic-units/EmailInboundGateVerdictReader', () => ({
  KyselyEmailInboundGateVerdictReader: class { readMailLabels = ports.labels },
}))
vi.mock('../atomic-units/AtomicUnitCandidateValidator', async original => ({ ...await original<any>(),
  validateAtomicUnitCandidate: ports.validate }))
vi.mock('../atomic-units/AtomicUnitRuntimeFactory', () => ({ createAtomicUnitFingerprintRuntime: () => ({
  ensureTenantKey: async () => {}, fingerprints: { semanticFingerprint: async () => ({ value: 'a'.repeat(64) }) } }) }))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({
  semanticMemoryLearningAllowed: ports.learning, memoryPassExternalLearningAllowed: ports.learning,
}))
import { GovernedChatAtomicUnitMaterializer } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'

const tenantId = '11111111-1111-4111-8111-111111111111', userId = '22222222-2222-4222-8222-222222222222'
const threadId = '33333333-3333-4333-8333-333333333333', sessionId = '44444444-4444-4444-8444-444444444444'
const runId = '55555555-5555-4555-8555-555555555555', turnId = '77777777-7777-4777-8777-777777777777'
const stepId = '88888888-8888-4888-8888-888888888888', mailId = '99999999-9999-4999-8999-999999999999'
const quote = 'Fictional TEST course moved to Friday.'
const at = new Date('2026-12-17T09:00:00Z')
const sourceText = `Before\n${quote}\nafter`

const scope = { tenantId, userId, threadId, sessionId, runId, stepId, turnId, sourceMessageId: null,
  leaseOwner: 'test', leaseGeneration: 1 }

beforeEach(() => {
  vi.clearAllMocks()
  ports.authority.mockResolvedValue({ origin: 'chat', agentId: 'test-agent', userMessage: 'Save this.' })
  ports.historical.mockResolvedValue(true)
  ports.lockMail.mockResolvedValue(undefined)
  ports.learning.mockResolvedValue(true)
  ports.labels.mockImplementation(async ({ authorizedMessageIds }: { authorizedMessageIds: string[] }) =>
    new Map(authorizedMessageIds.map(id => [id, []])))
})

function toolStep(overrides: Record<string, unknown> = {}) {
  return { id: stepId, run_id: runId, session_id: sessionId, agent_id: 'test-agent', turn_id: turnId, thread_id: threadId,
    user_message_id: null, final_message_id: null, message_role: 'user', tool_key: 'email_message_read',
    input_json: { record_ref: `email_message:${mailId}` }, normalized_input_json: null,
    result_json: { tool_result: sourceText }, created_at: at, step_index: 0, ...overrides }
}
function artifactFixture(policy: Record<string, unknown>) {
  const result = createRecordingKysely(index =>
    index === 0 ? [{ step_index: 0, created_at: at, started_at: at }]
      : index === 1 ? [toolStep()] : index === 2 ? [policy] : [])
  Object.defineProperty(result.db, 'isTransaction', { value: true })
  return result
}

it.each([
  ['no_ai', { no_ai_usage: true, deleted_at: null, visibility_scope: 'scope' }],
  ['deleted', { no_ai_usage: false, deleted_at: at, visibility_scope: 'scope' }],
  ['restricted', { no_ai_usage: false, deleted_at: null, visibility_scope: 'restricted' }],
])('names %s next to the umbrella code when the run receipt is withheld', async (reason, policy) => {
  const actual = await vi.importActual<typeof import('./ChatAtomicUnitSourceRegistrationService')>('./ChatAtomicUnitSourceRegistrationService')
  const { db } = artifactFixture({ source_hash: 'a'.repeat(64), source_version: 7, ...policy })
  await expect(actual.readRunningToolArtifact(db, scope as never, quote)).rejects.toMatchObject({
    message: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED', mailSourceReason: reason })
  await db.destroy()
})

it('names a failed mail source lock instead of the umbrella code alone', async () => {
  const actual = await vi.importActual<typeof import('./ProactiveMailEvidence')>('./ProactiveMailEvidence')
  const { db } = createRecordingKysely(() => [])
  const source = { object: { tenant_id: tenantId, object_type: 'email_message' as const, object_id: mailId },
    sourceHash: 'a'.repeat(64), sourceVersion: '9', createdAt: at, text: sourceText, quoteStart: 7,
    quoteEnd: 7 + quote.length, snapshot: {}, trustTier: 'untrusted' as const, senderEmail: null, visibilityScope: 'scope' as const }
  expect(await actual.revalidateProactiveMailSource(db, { tenantId, userId }, source))
    .toEqual({ code: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED', reason: 'lock_failed' })
  await db.destroy()
})

function mailSource() {
  return { object: { tenant_id: tenantId, object_type: 'email_message', object_id: mailId },
    sourceHash: 'a'.repeat(64), sourceVersion: '9', createdAt: at, text: sourceText, quoteStart: 7,
    quoteEnd: 7 + quote.length, trustTier: 'untrusted', senderEmail: null, visibilityScope: 'scope', snapshot: {} }
}
function toolArtifact() {
  return { authority: { origin: 'chat', agentId: 'test-agent' }, sourceRunId: runId, stepId,
    source: 'mail' as const, sourceHash: 'a'.repeat(64), sourceVersion: '9', sourcePayload: {},
    text: sourceText, sourceText, document: undefined, inferred: false, createdAt: at, objectType: undefined,
    sourceScope: { tenantId, userId, runId, sessionId, agentId: 'test-agent', threadId, turnId,
      userMessageId: null, finalMessageId: null, origin: 'chat' as const } }
}
function materialize() {
  const { db } = createRecordingKysely(() => [{ id: runId, source_version: 9, source_hash: 'a'.repeat(64), updated_at: at,
    deleted_at: null, no_ai_usage: false, privacy_flags: {}, visibility_scope: 'scope', source_kind: 'system_created' }])
  const materializer = new GovernedChatAtomicUnitMaterializer(db, {} as never, {} as never)
  ;(materializer as any).rollout = { isExecutionAllowed: async () => true }
  ports.validate.mockReturnValue({ ok: false, reasons: ['TEST_CAPTURE'] })
  const action = materializer.materializeRunToolStatement({ scope: scope as never,
    proposal: { category: 'source_fact', labelKey: 'chat.source_fact', summary: quote, sourceQuote: quote,
      confidence: 0.9, assertionId: 'a1' }, classifier: { provider: 'test', model: 'test', promptVersion: 'test' } } as never)
  return { db, action }
}

it('writes a quote whose mail hash changed and marks the result with the tool citation', async () => {
  ports.read.mockResolvedValue(toolArtifact())
  ports.mail.mockResolvedValue({ status: 'ok', sources: [mailSource()] })
  ports.lockMail.mockResolvedValue({ code: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED', reason: 'hash_changed' })
  const { db, action } = materialize()
  expect(await action).toEqual({ status: 'rejected', reason: 'RUN_STATEMENT_POLICY:TEST_CAPTURE',
    mail_source_unverified: 'hash_changed' })
  const candidate = ports.validate.mock.calls[0]![0]
  expect(candidate.evidence_refs[0].provenance.source).toBe('tool')
  expect(candidate.evidence_refs[0].locator).toMatchObject({ type: 'tool_artifact', artifact_ref: { object_id: runId } })
  await db.destroy()
})

it('still refuses a NoAI mail source and names the reason', async () => {
  ports.read.mockResolvedValue(toolArtifact())
  ports.mail.mockResolvedValue({ status: 'ok', sources: [mailSource()] })
  ports.lockMail.mockResolvedValue({ code: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED', reason: 'no_ai' })
  const { db, action } = materialize()
  expect(await action).toEqual({ status: 'rejected', reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED',
    mail_source_reason: 'no_ai' })
  expect(ports.validate).not.toHaveBeenCalled()
  await db.destroy()
})

it('writes a quote whose mail was not observed as a native source and marks it', async () => {
  ports.read.mockResolvedValue(toolArtifact())
  ports.mail.mockResolvedValue({ status: 'ok', sources: [] })
  const { db, action } = materialize()
  expect(await action).toEqual({ status: 'rejected', reason: 'RUN_STATEMENT_POLICY:TEST_CAPTURE',
    mail_source_unverified: 'not_observed_in_run' })
  expect(ports.lockMail).not.toHaveBeenCalled()
  await db.destroy()
})
