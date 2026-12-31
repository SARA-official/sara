import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withLocalTimeFields } from '../../ai-employees/canonical/tools/executor/localTimeFields'
import { buildReadAdapterResult } from '../../services/read-adapters/ReadAdapter'
import type { ToolBrokerIntent } from '../types'
import {
  buildInternalReadResult,
  defaultToolBrokerInternalCapabilityExecutors,
  WORKSPACE_READ_CAPABILITY_ID,
  type ToolBrokerInternalExecution,
} from './InternalCapabilityExecutors'

const mocks = vi.hoisted(() => ({
  thread: vi.fn(),
  session: vi.fn(),
  step: vi.fn(),
  leaf: vi.fn(),
  proof: vi.fn(),
  mailDisclosure: vi.fn(),
  unitPages: vi.fn(),
  headPages: vi.fn(),
  derivationPages: vi.fn(),
  subjects: vi.fn(),
  source: vi.fn(),
  replay: vi.fn(),
}))

vi.mock('../../db/repositories/agentSession', async importOriginal => ({
  ...await importOriginal<typeof import('../../db/repositories/agentSession')>(),
  getBrokerRecoveryThreadBinding: mocks.thread,
  getBrokerRecoveryCurrentSession: mocks.session,
  getBrokerRecoverableReadStep: mocks.step,
  getWorkingSummaryLeafStep: mocks.leaf,
  getWorkingSummaryProofStep: mocks.proof,
}))

vi.mock('../../db/repositories/atomicUnitContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../db/repositories/atomicUnitContext')>(),
  readAtomicSummaryUnitsPage: mocks.unitPages,
  readAtomicSummaryHeadsPage: mocks.headPages,
  readAtomicSummaryDerivationsPage: mocks.derivationPages,
  readAtomicSummaryEvidencePage: async () => ({ rows: [], next: null }),
}))

vi.mock('../../services/atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: () => ({}),
}))

vi.mock('../../services/atomic-units/AtomicContextService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/atomic-units/AtomicContextService')>(),
  createAtomicContextSourceDisclosureSnapshotReader: () => mocks.source,
  KyselyAtomicContextRepository: class {
    resolveReadableSubjects = mocks.subjects
  },
}))

vi.mock('../../services/retrieval/EmailRetrievalGatewayService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/retrieval/EmailRetrievalGatewayService')>(),
  EmailRetrievalGatewayService: class {
    readMessageDetailDisclosureSnapshot = mocks.mailDisclosure
  },
}))

vi.mock('../../services/read-adapters/ReadAdapterRegistry', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/read-adapters/ReadAdapterRegistry')>(),
  createDefaultReadAdapterRegistry: () => ({ knowledge: {} }),
  readWorkspaceDomain: mocks.replay,
}))

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const threadId = '00000000-0000-4000-8000-000000000003'
const sessionId = '00000000-0000-4000-8000-000000000004'
const stepId = '00000000-0000-4000-8000-000000000005'
const readRunId = '00000000-0000-4000-8000-000000000006'
const reopenRunId = '00000000-0000-4000-8000-000000000007'
const otherId = '00000000-0000-4000-8000-000000000008'
const emailRef = 'email_message:00000000-0000-4000-8000-000000000009'
const attachmentRef = 'email_attachment:00000000-0000-4000-8000-000000000010'
const unitId = '00000000-0000-4000-8000-000000000011'
const storedAt = '2026-11-28T10:00:00.000Z'
const callId = 'original-tool-call'
const emailRequest = { domain: 'email', read_mode: 'detail', record_ref: emailRef, answer_contract: 'verify' }
const knowledgeRequest = {
  domain: 'knowledge', read_mode: 'search', answer_contract: 'research', question: 'What did we find?',
} satisfies NonNullable<ToolBrokerIntent['workspace']>
const intentBase = {
  operation: 'read', capability_id: WORKSPACE_READ_CAPABILITY_ID, entity: 'workspace',
  mode: 'read', coverage_goal: 'bounded', result_level: 'preview',
} as const
const timeZone = 'Europe/Vienna'

function mailOriginal() {
  return withLocalTimeFields({ result: {
    records: [{ ref: emailRef, effective_at: storedAt, body_preview: 'Original mail text.',
      segments: [{ sent_at: storedAt }], attachments: [{ ref: attachmentRef }] }],
    read_adapter_meta: { query_shape: 'email.message_detail', disclosure_receipt: {
      message_ref: emailRef, source_revision: 'mail-r1', content_revision: 'content-r1',
      attachment_graph_revision: 'graph-r1',
    } },
  } }, timeZone)
}

function currentMail(sourceRefs: string[] = [emailRef, attachmentRef]) {
  return {
    source_refs: sourceRefs, source_revision: 'mail-r1', content_revision: 'content-r1',
    attachment_graph_revision: 'graph-r1',
  }
}

function installStoredRead(original: unknown, request: Record<string, unknown>, tool = 'workspace_read') {
  const raw = JSON.stringify(original)
  const step = {
    id: stepId, session_id: sessionId, tool_call_id: callId, tool_key: tool, run_id: readRunId,
    result_json: { tool_result: raw }, normalized_input_json: request, input_json: request, created_at: new Date(storedAt),
  }
  mocks.step.mockImplementation((_scope, binding) =>
    binding.step_id === stepId && binding.tenant_id === tenantId && binding.sessionId === sessionId &&
    binding.threadId === threadId && binding.userId === userId ? step : undefined)
  mocks.leaf.mockResolvedValue(step)
  mocks.proof.mockResolvedValue(step)
  return `chat_read_result:${stepId}:${createHash('sha256').update(raw).digest('hex')}`
}

function workspaceExecutor() {
  return defaultToolBrokerInternalCapabilityExecutors({}).find(executor =>
    executor.capability_id === WORKSPACE_READ_CAPABILITY_ID)!
}

function openRead(ref: string, requestedBy = userId) {
  return workspaceExecutor().execute({
    tenantId, requestedBy, agentSessionRunId: reopenRunId, traceId: 'recovery',
    intent: { ...intentBase, workspace: { domain: 'knowledge', read_mode: 'object', answer_contract: 'verify', record_ref: ref } },
    signal: new AbortController().signal,
  })
}

function expectHistorical(result: ToolBrokerInternalExecution, original: unknown,
  request: Record<string, unknown>, tool = 'workspace_read') {
  expect(result).toMatchObject({
    status: 'success', negative_claims_allowed: false, source_mode: 'synced',
    records: [{ tool_call_id: callId, tool_result: original, payload: request,
      historical_snapshot: true, instruction_authority: false, stored_at: storedAt, source_changed_since: true,
      current_reread: { tool, arguments: request } }],
    limitations: [`Stored at ${storedAt}; at least one source changed since. Current version: repeat ${tool} with the stored request (payload).`],
  })
  expect(result.records).toHaveLength(1)
  expect((result.records[0] as { tool_result: unknown }).tool_result).toEqual(original)
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.thread.mockImplementation((_scope, request) => request.user_id === userId
    ? { thread_id: threadId, turn_thread_id: threadId } : undefined)
  mocks.session.mockResolvedValue({ session_id: sessionId, thread_id: threadId })
})

describe('chat_read_result recovery with current source authority', () => {
  it('returns the original changed mail with its stored time and exact reread request', async () => {
    const original = mailOriginal()
    mocks.mailDisclosure.mockImplementation(({ allowChanged, issued }) =>
      allowChanged && !('effective_at_local' in issued) && !('sent_at_local' in issued.segments[0])
        ? { ...currentMail(), source_revision: 'mail-r2' } : null)
    const ref = installStoredRead(original, emailRequest)
    expectHistorical(await openRead(ref), original, emailRequest)
    expect(mocks.mailDisclosure).toHaveBeenLastCalledWith(expect.objectContaining({
      tenantId, userId, messageRef: emailRef, allowChanged: true,
      issued: expect.not.objectContaining({ effective_at_local: expect.anything() }),
    }))
    expect(original.result.records[0]).toHaveProperty('effective_at_local')
    expect(original.result.records[0]?.segments[0]).toHaveProperty('sent_at_local')
  })

  it.each(['workspace_read', 'connected_system_read'])('returns a changed knowledge unit through %s', async tool => {
    const objectRefId = otherId
    const ref = `atomic_unit:${unitId}`
    const original = { result: { records: [{ ref, text: 'Original knowledge.' }] } }
    const version = { sourceVersion: 'r2', sourceHash: 'new-hash' }
    mocks.unitPages.mockResolvedValue({ rows: [{ id: unitId, updated_at: '2026-11-28T11:00:00Z',
      subject_object_ref_id: objectRefId, primary_scope_object_ref_id: objectRefId }], next: null })
    mocks.headPages.mockResolvedValue({ rows: [{ current_unit_id: unitId, exposure_state: 'active' }], next: null })
    mocks.derivationPages.mockResolvedValue({ rows: [{ unit_id: unitId, object_ref_id: objectRefId,
      source_version: version.sourceVersion, source_hash: version.sourceHash }], next: null })
    mocks.subjects.mockResolvedValue(new Map([[objectRefId, { ...version, ref: { objectType: 'contact' } }]]))
    mocks.source.mockResolvedValue({ source_version: version.sourceVersion, source_hash: version.sourceHash })

    expectHistorical(await openRead(installStoredRead(original, knowledgeRequest, tool)), original, knowledgeRequest, tool)
    expect(mocks.source).toHaveBeenCalledWith({ tenantId, userId, objectRefId })
  })

  it('keeps the existing unmarked result when the original proof is current', async () => {
    const original = mailOriginal()
    mocks.mailDisclosure.mockImplementation(({ issued }) => 'effective_at_local' in issued ? null : currentMail())
    const ref = installStoredRead(original, emailRequest)
    const result = await openRead(ref)
    expect(result).toMatchObject({ status: 'success', limitations: [], source_mode: 'live' })
    expect(result.records).toEqual([{ ref, tool_call_id: callId, tool_result: original, payload: emailRequest }])
    expect(mocks.proof).toHaveBeenCalledOnce()
  })

  it('withholds the whole read when a referenced attachment is deleted', async () => {
    mocks.mailDisclosure.mockImplementation(({ allowChanged }) => allowChanged ? currentMail([emailRef]) : null)
    const result = await openRead(installStoredRead(mailOriginal(), emailRequest))
    expect(result).toMatchObject({ status: 'partial', returned_count: 0,
      records: [{ status: 'permission_unconfirmed' }] })
    expect(result.records[0]).not.toHaveProperty('tool_result')
    expect(mocks.replay).not.toHaveBeenCalled()
  })

  it('withholds an original when the canonical mail snapshot rejects a current NoAI source', async () => {
    mocks.mailDisclosure.mockResolvedValue(null)
    const result = await openRead(installStoredRead(mailOriginal(), emailRequest))
    expect(result).toMatchObject({ status: 'partial', returned_count: 0,
      records: [{ status: 'permission_unconfirmed' }] })
    expect(result.records[0]).not.toHaveProperty('tool_result')
    expect(mocks.mailDisclosure).toHaveBeenLastCalledWith(expect.objectContaining({ messageRef: emailRef, allowChanged: true }))
    expect(mocks.replay).not.toHaveBeenCalled()
  })

  it.each(['user', 'session', 'thread'])('rejects a read handle from a different %s', async scope => {
    const ref = installStoredRead(mailOriginal(), emailRequest)
    if (scope === 'session') mocks.session.mockResolvedValue({ session_id: otherId, thread_id: threadId })
    if (scope === 'thread') {
      mocks.thread.mockResolvedValue({ thread_id: otherId, turn_thread_id: otherId })
      mocks.session.mockResolvedValue({ session_id: sessionId, thread_id: otherId })
    }

    await expect(openRead(ref, scope === 'user' ? otherId : userId)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(mocks.mailDisclosure).not.toHaveBeenCalled()
  })

  it('keeps exact canonical re-execution for a read without a source list', async () => {
    mocks.replay.mockResolvedValue(buildReadAdapterResult({ records: [], sourceRefs: [], examinedCount: 0,
      hasMore: false, predicateExhausted: false, negativeClaimsAllowed: false,
      authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit_head', tenant_scoped: true, read_path: 'canonical_domain_service' },
      queryShape: 'knowledge.atomic_search', answerContract: 'research' }))
    const executor = workspaceExecutor()
    const intent = executor.validateIntent({ ...intentBase, workspace: knowledgeRequest })
    const execution = await executor.execute({ tenantId, requestedBy: userId, chatThreadId: threadId,
      intent, traceId: 'original', signal: new AbortController().signal })
    const adapter = { id: 'sara-test', version: '1' }
    const original = withLocalTimeFields({ trace_id: 'original', capability: { adapter_id: adapter.id, adapter_version: adapter.version },
      result: buildInternalReadResult({ intent, execution, traceId: 'original', adapter, resource: executor.resource }) }, timeZone)
    const ref = installStoredRead(original, knowledgeRequest)

    const result = await openRead(ref)
    expect(result).toMatchObject({ status: 'success', limitations: [] })
    expect(result.records).toEqual([{ ref, tool_call_id: callId, tool_result: original, payload: knowledgeRequest }])
    expect(mocks.replay).toHaveBeenCalledTimes(2)
    expect(mocks.leaf).not.toHaveBeenCalled()
  })
})
