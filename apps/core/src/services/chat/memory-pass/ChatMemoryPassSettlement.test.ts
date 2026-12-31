import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  flags: vi.fn(), skip: vi.fn(), fail: vi.fn(), complete: vi.fn(), release: vi.fn(), checkpoint: vi.fn(), writer: vi.fn(), model: vi.fn(),
  run: vi.fn(), step: vi.fn(), check: vi.fn(), job: vi.fn(), lease: vi.fn(), empty: vi.fn(),
}))
vi.mock('../../../db/repositories/preparedJob', () => ({ getChatMemoryPassJob: m.job }))
vi.mock('../../../db/repositories/agentSession', () => ({
  agentSessionScope: () => ({}), upsertMemoryPassExecutionRun: m.run, insertMemoryPassExecutionStep: m.step,
  getMemoryPassExecutionSource: () => ({ id: 'turn', agent_session_id: 'session', thread_id: 'thread',
    requested_by_user_id: 'owner', owner_user_id: 'owner', final_message_id: 'reply', user_message_id: 'request' }),
}))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({
  PreparedWorkLedgerService: class {
    extendLease = async () => true
    hasActiveLease = m.lease
    skipClaimed = m.skip
    fail = m.fail
    complete = m.complete
    releaseUnstartedClaim = m.release
  },
}))
vi.mock('../../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = async () => ({ tenantId: 'tenant', memberships: [{ tenant_id: 'tenant', role: 'user' }] })
} }))
vi.mock('../../RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: () => ({ build_commit: '0'.repeat(40) }) }))
vi.mock('./ChatMemoryPassTrigger', () => ({
  CHAT_MEMORY_PASS_VARIANT: 'chat_memory_pass', chatMemoryPassRunId: () => 'pass',
  readChatMemoryPassFlags: m.flags,
}))
vi.mock('./ChatMemoryPassProposalCheckpoint', () => ({ MemoryPassProposalPending: class extends Error {}, ChatMemoryPassProposalCheckpoint: class { read = m.checkpoint } }))
vi.mock('./ChatMemoryPassCandidateBlock', () => ({ buildChatMemoryPassCandidateBlock: vi.fn(),
  MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE: 'MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE' }))
vi.mock('./ChatMemoryPassRequestBuilder', () => ({}))
vi.mock('./ChatMemoryPassExternalRequest', () => ({}))
vi.mock('../../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({}))
vi.mock('./ChatMemoryPassRecovery', () => ({ ChatMemoryPassRecoveryError: class extends Error {} }))
vi.mock('./ChatMemoryPassModel', () => ({ ChatMemoryPassProviderError: class extends Error {},
  MEMORY_PASS_MAX_PAGES: 3, MEMORY_PASS_PAGE_SIZE: 15 }))
vi.mock('./ChatMemoryPassNeighbors', () => ({ finishChatMemoryPassRepresentations: m.check, countChatMemoryPassFactAnchors: vi.fn() }))
vi.mock('../../atomic-units/MemoryCommitService', () => ({ MemoryCommitService: class { commit = m.writer } }))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  createChatMaterializationLeaseKeeper: () => ({ renewed: Promise.resolve(), stop: vi.fn() }),
}))
vi.mock('../../../ai-employees/canonical/runtime/harnessInterventions', () => ({ createMemoryPassOutcomeIntervention: vi.fn() }))
vi.mock('../../../ai-employees/canonical/runtime/emitRuntimeEvent', () => ({
  persistRuntimeEventInTransaction: vi.fn(), runtimeEventDedupId: (...args: string[]) => args.join('-'),
}))
vi.mock('./ChatMemoryPassProposalJournal', async original => ({
  ...await original<typeof import('./ChatMemoryPassProposalJournal')>(), appendMemoryPassEmptyCompletion: m.empty,
}))
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'

const lease = { tenantId: 'tenant', preparedJobId: 'job', workerId: 'worker', leaseGeneration: 1 }
const metadata = { source_run_id: '00000000-0000-4000-8000-000000000001', session_id: 'session', thread_id: 'thread',
  user_message_id: 'request', reply_message_id: 'reply', requested_by_user_id: 'owner' }
const saved = { ref: 'a', proposal_ordinal: 0, unit_id: 'stored', action: 'stored', outcome: 'executed' }
const proof = { confirmation: { confirmed: 1, unconfirmed: 0 }, entries_proposed: 1, question_no_store: 0,
  status: 'completed', reason: 'committed', neighbor_check: { status: 'deferred', reason: 'representation_deferred' } }
function execute(pass?: object, entries: Array<{ ref: string; [key: string]: unknown }> = [saved], wait = { jobs: ['index'], objects: [], saved: [] } as object) {
  m.job.mockResolvedValue({ id: 'job', attempt: 2, source_job_id: 'turn', created_at: new Date(), metrics_json: {
    memory_pass: metadata, ...(pass && { neighbor_wait: wait }),
  } })
  const writes: {table: string; value: any}[] = []
  const query = (table: string) => {
    const record = (value: any) => { writes.push({ table, value }); return q }
    const q: any = { select: () => q, where: () => q, orderBy: () => q, limit: () => q, returning: () => q,
      values: record, set: record, onConflict: () => q, executeTakeFirst: async () => undefined,
      executeTakeFirstOrThrow: async () => table === 'agent_session_step'
        ? { id: 'step', result_json: { tool_result: { pass, entries, proposals: entries.map(({ ref }) => ({ ref })) } } } : { content: 'Answer', created_at: new Date() },
      execute: async () => table === 'agent_session_context_block' ? writes.flatMap(w => w.table === table &&
        Array.isArray(w.value) ? w.value : []) : [] }
    return q
  }
  const db: any = { isTransaction: true, selectFrom: query, updateTable: query, insertInto: query,
    transaction: () => ({ execute: (work: any) => work(db) }) }
  return { writes, result: new ChatMemoryPassExecutor(db, m.model).executeClaimed(lease) }
}
beforeEach(() => {
  vi.resetAllMocks()
  m.flags.mockResolvedValue({enabled:true, dry_run:false, catalog_variant:false})
  m.lease.mockResolvedValue(true)
  m.complete.mockResolvedValue(true)
  m.fail.mockResolvedValue('permanent_error')
  m.release.mockResolvedValue(true)
  m.check.mockImplementation(async (_db, { onCheck }) => { onCheck({ status: 'judge_ran' }, []); return [] })
  m.checkpoint.mockResolvedValue({ modelResult: { proposals: { entries: [{ ref: 'a' }, { ref: 'b' }] } },
    candidates: { sources: [], memories: [], objects: [] } })
  m.writer.mockResolvedValue({ entries: [saved], question_no_store: 0 })
})
describe('memory pass settlement under a claimed lease', () => {
  it('records each applied proposal and the missing sibling once, leaving the pass terminal without retry', async () => {
    const { result, writes } = execute()
    await expect(result).resolves.toMatchObject({ completed: false, metrics: { memory_pass_status: 'failed',
      memory_pass_reason: 'unconfirmed', confirmation: { confirmed: 1, unconfirmed: 1 } } })
    expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({ retryAt: null, error: expect.objectContaining({ retryable: false }) }))
    expect(m.writer).toHaveBeenCalledOnce()
    expect(m.run.mock.calls.at(-1)?.[1]).toMatchObject({ stop_reason: 'memory_pass_failed' })
    expect(m.step.mock.calls[0]?.[1]).toMatchObject({ status: 'failed', result_status: 'error' })
    expect(writes.filter(w => w.value.block_type === 'chat_memory_proposal_pending')).toHaveLength(1)
    expect(m.complete).not.toHaveBeenCalled()
    expect(m.model).not.toHaveBeenCalled()
  })
  it('can finish when both proposals have distinct durable receipts', async () => {
    m.writer.mockResolvedValue({ entries: [saved, { ...saved, ref: 'b', proposal_ordinal: 1, unit_id: 'other' }], question_no_store: 0 })
    await expect(execute().result).resolves.toMatchObject({ completed: true, metrics: { confirmation: { confirmed: 2, unconfirmed: 0 } } })
    expect(m.fail).not.toHaveBeenCalled()
    expect(m.complete).toHaveBeenCalledOnce()
  })
  it.each([
    { label: 'missing confirmation', pass: { ...proof, confirmation: undefined } },
    { label: 'unconfirmed sibling', pass: { ...proof, confirmation: { confirmed: 1, unconfirmed: 1 } } },
    { label: 'unrelated failed step', pass: { ...proof, status: 'failed', failure_code: 'OTHER' } },
    { label: 'unfinished neighbor review', pass: { ...proof, status: 'failed', failure_code: 'MEMORY_NEIGHBOR_HEAD_CHANGED' } },
  ])('does not complete or replay a deferred pass with $label', async ({ pass }) => {
    if ('failure_code' in pass && pass.failure_code === 'MEMORY_NEIGHBOR_HEAD_CHANGED') m.check.mockRejectedValue(new Error('NEIGHBOR_REVIEW_FAILED'))
    await expect(execute(pass).result).resolves.toMatchObject({ completed: false })
    expect(m.fail).toHaveBeenCalledOnce()
    expect(m.complete).not.toHaveBeenCalled()
    expect(m.writer).not.toHaveBeenCalled()
    expect(m.model).not.toHaveBeenCalled()
  })
  it.each([
    { check: proof.neighbor_check, rechecked: true },
    { check: { status: 'judge_ran', reason: 'neighbor_judgments_completed' }, rechecked: false },
  ])('publishes the original actions after settlement, rechecked=$rechecked', async ({ check, rechecked }) => {
    const pass = { ...proof, neighbor_check: check, entries_proposed: 2, confirmation: { confirmed: 2, unconfirmed: 0 } }
    const second = { ...saved, ref: 'b', proposal_ordinal: 1, unit_id: 'another' }
    await expect(execute(pass, [saved, second]).result).resolves.toMatchObject({ completed: true,
      metrics: { memory_pass_status: 'completed', memory_pass_reason: 'committed', entry_actions: { invalid: 0, stored: 2 } } })
    expect(m.check).toHaveBeenCalledTimes(rechecked ? 1 : 0)
    expect(m.writer).not.toHaveBeenCalled()
    expect(m.model).not.toHaveBeenCalled()
  })
  it('retains the write count without converting an unfinished review to success', async () => {
    m.check.mockImplementationOnce(async (_db, { onCheck }) => {
      onCheck({ status: 'deferred', reason: 'representation_version_changed' }, [])
      return []
    })
    await expect(execute(proof).result).resolves.toMatchObject({ completed: false,
      metrics: { memory_pass_status: 'failed', memory_pass_reason: 'unconfirmed', entry_actions: { invalid: 0, stored: 1 } } })
    expect(m.fail).toHaveBeenCalledOnce()
    expect(m.complete).not.toHaveBeenCalled()
    expect(m.writer).not.toHaveBeenCalled()
    expect(m.model).not.toHaveBeenCalled()
  })
  it('keeps the safe error identity of a failed resumed review with the terminal receipt', async () => {
    const error = Object.assign(new Error('PRIVATE_MODEL_CONTENT'), { code: '55P03',
      stack: 'Error: private\n    at review (/app/apps/core/dist/workers/cli.js:23:7)' })
    m.check.mockRejectedValueOnce(error)
    const { result, writes } = execute(proof)
    expect(await result).toMatchObject({ completed: false })
    const updates = writes.filter(w => w.table === 'prepared_job').flatMap(w =>
      w.value.metrics_json.toOperationNode().parameters.map((p: { value?: string }) => p.value).filter(Boolean))
    expect(JSON.stringify(updates)).not.toContain('PRIVATE_MODEL_CONTENT')
    expect(JSON.parse(updates.at(-1))).toMatchObject({ memory_pass: { attempt_failures: [
      { attempt: 2, worker_release: '0'.repeat(40), stage: 'after_commit', code: '55P03', source_locations: ['workers/cli.js:23:7'] },
    ] } })
  })
  it('exports only known actions and distinguishes an invalid proposal from a rejected write', async () => {
    const entries = [saved, { ref: 'b', action: 'unconfirmed', error_code: 'ENTRY_SCHEMA_INVALID' },
      { ref: 'c', action: 'unconfirmed', error_code: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE' },
      { ref: 'd', action: 'rejected' }, { ref: 'e', action: 'unexpected text' }]
    const { metrics } = await execute(proof, entries).result
    expect(metrics.entry_actions).toEqual({ invalid: 2, stored: 1, unconfirmed: 2, rejected: 1 })
    expect(m.complete).not.toHaveBeenCalled()
  })
  it('preserves action counts when the resumed review still has to wait', async () => {
    m.check.mockImplementationOnce(async (_db, { onWait }) => {
      onWait({ jobs: ['index'], objects: [], saved: [] })
      return []
    })
    await expect(execute(proof).result).resolves.toMatchObject({ completed: false,
      metrics: { memory_pass_reason: 'representation_deferred', entry_actions: { invalid: 0, stored: 1 } } })
    expect(m.release).toHaveBeenCalledOnce()
    expect(m.complete).not.toHaveBeenCalled()
  })
  it('exports the resumed receipt through the real Logolytics part writer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-memory-resume-'))
    try {
      const turnId = '00000000-0000-4000-8000-000000000001'
      const tenantId = '00000000-0000-4000-8000-000000000002'
      const preparedJobId = '00000000-0000-4000-8000-000000000003'
      vi.resetModules()
      vi.stubEnv('LOGOLYTICS_ROOT', directory)
      const { summarizeLogolyticsMemoryPass } = await import('../../../observability/logolytics')
      await summarizeLogolyticsMemoryPass({ tenantId, preparedJobId, workerBuild: 'a'.repeat(40) }, bind => {
        bind({ turnId, purpose: 'reply', queuedAt: new Date().toISOString() })
        return execute(proof).result
      })
      const parts = join(directory, 'chat-turn-parts', turnId)
      const files = await readdir(parts)
      expect(files).toHaveLength(1)
      const part = JSON.parse(await readFile(join(parts, files[0]!), 'utf8'))
      expect(part).toMatchObject({ turnId, preparedJobId, status: 'completed', reason: 'committed',
        entryActions: { invalid: 0, stored: 1 } })
      expect(m.model).not.toHaveBeenCalled()
      expect(m.writer).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
      await rm(directory, { recursive: true, force: true })
    }
  })
  it('finishes a confirmed resume once without replaying the source or writer', async () => {
    await expect(execute(proof).result).resolves.toMatchObject({ completed: true })
    expect(m.complete).toHaveBeenCalledOnce()
    expect(m.writer).not.toHaveBeenCalled()
    expect(m.model).not.toHaveBeenCalled()
  })
})

it('records an unfinished run and one committed step while waiting for the vector', async () => {
  m.writer.mockResolvedValue({ entries: [saved, { ...saved, ref: 'b', proposal_ordinal: 1, unit_id: 'other' }], question_no_store: 0 })
  m.check.mockImplementationOnce(async (_db, { onWait, onCheck }) => {
    onWait({ jobs: ['index'], objects: [], saved: [] })
    onCheck(proof.neighbor_check, [])
    return []
  })
  const { completed, metrics } = await execute().result
  expect(completed).toBe(false)
  expect(metrics).toMatchObject({ memory_pass_status: 'pending', memory_pass_reason: 'representation_deferred' })
  expect(metrics.memory_pass_ended_at).toBeUndefined()
  expect(m.run.mock.calls.at(-1)?.[1]).toMatchObject({ finished_at: null, stop_reason: null })
  expect(m.step).toHaveBeenCalledOnce()
  expect(m.release).toHaveBeenCalledOnce()
  expect(m.complete).not.toHaveBeenCalled()
})

it('closes the pass only after its complete judgment and includes the interval between claims', async () => {
  const started = Date.now() - 60_000
  const { result, writes } = execute({ ...proof, started_at: new Date(started).toISOString() })
  const { metrics } = await result
  expect(metrics.memory_pass_status).toBe('completed')
  expect(Date.parse(String(metrics.memory_pass_ended_at)) - started).toBeGreaterThanOrEqual(60_000)
  const terminal = writes.filter(w => w.table === 'agent_session_run' && w.value.finished_at)
  expect(terminal).toHaveLength(1)
  expect(terminal[0]!.value).toMatchObject({ stop_reason: 'memory_pass_completed', executed_action_count: 1 })
  expect(m.complete.mock.calls[0]?.[0].metrics.memory_pass).toMatchObject({ status: 'completed', reason: 'committed' })
  expect(m.writer).not.toHaveBeenCalled()
})

it.each([true, false])('distinguishes a parked skip from completion and lease loss (%s)', async accepted => {
  m.flags.mockResolvedValue({ enabled: false })
  m.skip.mockResolvedValue(accepted)
  const { completed, metrics } = await execute(proof).result
  expect(completed).toBe(accepted)
  expect(metrics.memory_pass_status).toBe(accepted ? 'skipped' : 'lease_lost')
  expect(metrics.memory_pass_reason).toBe(accepted ? 'pass_disabled' : undefined)
  expect(m.writer).not.toHaveBeenCalled()
  expect(m.complete).not.toHaveBeenCalled()
})

it('settles a stored note while keeping only the optional neighbor review for a later key', async () => {
  const wait = { jobs: [], objects: [], saved: ['in-turn'], missingEmbeddingKey: true }
  m.checkpoint.mockResolvedValue({ modelResult: { proposals: { entries: [{ ref: 'a' }] } },
    candidates: { sources: [], memories: [], objects: [] } })
  m.check.mockImplementationOnce(async (_db, { onWait, onCheck }) => {
    onWait(wait)
    onCheck({ ...proof.neighbor_check, judgments: 0, limitations: ['EMBEDDING_PROVIDER_CREDENTIAL_MISSING'] }, [])
    return []
  })
  await expect(execute().result).resolves.toMatchObject({ completed: true, metrics: {
    memory_pass_status: 'completed', memory_pass_reason: 'committed', confirmation: { confirmed: 1, unconfirmed: 0 } } })
  expect(m.complete).toHaveBeenCalledWith(expect.objectContaining({ metrics: expect.objectContaining({ neighbor_wait: wait }) }))
  expect(m.release).not.toHaveBeenCalled()
  expect(m.fail).not.toHaveBeenCalled()
  expect(m.run.mock.calls.at(-1)?.[1]).toMatchObject({ stop_reason: 'memory_pass_completed' })
  expect(m.step.mock.calls[0]?.[1].result_json.tool_result.pass.neighbor_check).toMatchObject({ status: 'deferred', judgments: 0 })
})

it('binds the first real generation after setup without another model call or write', async () => {
  const wait = { jobs: [], objects: [], saved: ['in-turn'], missingEmbeddingKey: true }
  m.check.mockImplementationOnce(async (_db, { onWait }) => {
    onWait({ jobs: ['first-generation'], objects: [], saved: wait.saved })
    return []
  })
  const { result, writes } = execute(proof, [saved], wait)
  await expect(result).resolves.toMatchObject({ completed: false, metrics: { memory_pass_status: 'pending' } })
  expect(m.check.mock.calls[0]![1]).toMatchObject({ expectedJobs: undefined, savedThisTurnUnitIds: wait.saved })
  const binding = writes.find(row => row.table === 'prepared_job')!.value.metrics_json.toOperationNode()
  expect(JSON.stringify(binding)).toContain('first-generation')
  expect(m.writer).not.toHaveBeenCalled()
  expect(m.model).not.toHaveBeenCalled()
})

it('checks the same generation when a previously removed embedding key returns', async () => {
  const wait = { jobs: ['bound-job'], objects: [], saved: [], missingEmbeddingKey: true }
  await expect(execute(proof, [saved], wait).result).resolves.toMatchObject({ completed: true })
  expect(m.check.mock.calls[0]![1].expectedJobs).toEqual(wait.jobs)
  expect(m.writer).not.toHaveBeenCalled()
})

it('does not confirm a missing sibling just because no embedding key was supplied', async () => {
  m.check.mockImplementationOnce(async (_db, { onWait, onCheck }) => {
    onWait({ jobs: [], objects: [], saved: [], missingEmbeddingKey: true })
    onCheck(proof.neighbor_check, [])
    return []
  })
  await expect(execute().result).resolves.toMatchObject({ completed: false, metrics: {
    memory_pass_reason: 'unconfirmed', confirmation: { confirmed: 1, unconfirmed: 1 } } })
  expect(m.fail).toHaveBeenCalledOnce()
  expect(m.complete).not.toHaveBeenCalled()
})
