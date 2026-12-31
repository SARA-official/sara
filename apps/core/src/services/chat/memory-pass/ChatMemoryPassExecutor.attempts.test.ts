import { beforeEach, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ neighbors: vi.fn(), release: vi.fn(), fail: vi.fn(), active: vi.fn(), outcomes: vi.fn(), commit: vi.fn(), read: vi.fn(), order: [] as string[] }))
vi.mock('./ChatMemoryPassProposalJournal', async importOriginal => ({
  ...await importOriginal<typeof import('./ChatMemoryPassProposalJournal')>(),
  appendMemoryPassProposalOutcomes: m.outcomes, appendMemoryPassWriterRejections: vi.fn(),
  appendMemoryPassNoProposalFailure: vi.fn(), appendMemoryPassEmptyCompletion: vi.fn(),
}))
// The one return of refused entries keeps its answer in the database; here the call is made directly.
vi.mock('./ChatMemoryPassCorrection', async importOriginal => ({ ...await importOriginal<typeof import('./ChatMemoryPassCorrection')>(),
  askCorrectionOnce: async (_db: unknown, _source: unknown, _run: string, ask: () => Promise<unknown[]>) => ask() }))
vi.mock('./ChatMemoryPassProposalCheckpoint', async importOriginal => ({
  ...await importOriginal<typeof import('./ChatMemoryPassProposalCheckpoint')>(),
  ChatMemoryPassProposalCheckpoint: class { read = m.read; reserve = vi.fn(); save = vi.fn() },
}))
vi.mock('../../atomic-units/MemoryCommitService', () => ({ MemoryCommitService: class { commit = m.commit } }))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({ PreparedWorkLedgerService: class {
  extendLease = async () => true; hasActiveLease = m.active; fail = m.fail; releaseUnstartedClaim = m.release; complete = async () => true
} }))
vi.mock('../../TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh() { return { tenantId: id(1), memberships: [{ tenant_id: id(1), role: 'user' }] } }
} }))
vi.mock('../../DatabaseTenantContext', () => ({ runWithDatabaseTenantContext: async (_context: unknown, work: () => unknown) => work() }))
vi.mock('../../RuntimeInstanceHeartbeatService', () => ({ getRuntimeBuildMetadata: () => ({ build_commit: 'a'.repeat(40) }) }))
vi.mock('../../../config/runtimeEnvironment', async importOriginal => ({
  ...await importOriginal<typeof import('../../../config/runtimeEnvironment')>(), getCapturedRuntimeEnvironmentIfPresent: () => undefined,
}))
vi.mock('../../../ai-employees/canonical/runtime/emitRuntimeEvent', () => ({
  runtimeEventDedupId: (...args: string[]) => args.join(':'), persistRuntimeEventInTransaction: vi.fn(),
}))
vi.mock('../../../ai-employees/canonical/runtime/harnessInterventions', () => ({ createMemoryPassOutcomeIntervention: vi.fn(async () => ({})) }))
vi.mock('../../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  createChatMaterializationLeaseKeeper: () => ({ renewed: Promise.resolve(), renewIfDue: async () => {}, stop: async () => {} }),
}))
vi.mock('./ChatMemoryPassCandidateBlock', () => ({ buildChatMemoryPassCandidateBlock: vi.fn(),
  MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE: 'MEMORY_PASS_CURRENT_SOURCE_UNAVAILABLE' }))
vi.mock('./ChatMemoryPassTrigger', () => ({ CHAT_MEMORY_PASS_VARIANT: 'chat_memory_pass', chatMemoryPassRunId: () => id(10),
  readChatMemoryPassFlags: async () => ({ enabled: true, dry_run: false, catalog_variant: true }) }))
vi.mock('./ChatMemoryPassNeighbors', () => ({ countChatMemoryPassFactAnchors: () => 0, finishChatMemoryPassRepresentations: m.neighbors }))
import { readMemoryPassProposal } from './ChatMemoryPassModel'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
const source = { id: id(2), agent_session_id: id(3), thread_id: id(4), requested_by_user_id: id(5), owner_user_id: id(5),
  user_message_id: id(6), final_message_id: id(7), model_id: 'fixture' }
const lease = { tenantId: id(1), preparedJobId: id(8), workerId: 'fixture', leaseGeneration: 1 }
const metadata = { source_run_id: id(9), session_id: id(3), thread_id: id(4), requested_by_user_id: id(5),
  user_message_id: id(6), reply_message_id: id(7) }
const proposal = (ref: string, value: string) => ({ ref, kind: 'chat_note', value, derivation: 'sara_research', wording: 'inferred', relation: 'new' })
const proposals = { entries: [proposal('e1', 'PRIVATE first note'), proposal('e2', 'PRIVATE second note')] }
const stored = { ref: 'e1', proposal_ordinal: 0, unit_id: id(20), action: 'stored', outcome: 'executed', kind: 'chat_note',
  value: 'PRIVATE first note', derivation: 'sara_research', wording: 'inferred', relation: 'new', target_unit_id: null,
  sources: [], subject: { type: 'chat_thread', label: '', resolved: true }, instruction_message_id: null }

function database() {
  const writes: { table: string; value: any }[] = []
  const db: any = { isTransaction: true, transaction: () => ({ execute: (work: any) => work(db) }),
    selectFrom: (table: string) => {
      const one = () => table === 'prepared_job' ? { id: lease.preparedJobId, source_job_id: source.id, metrics_json: { memory_pass: metadata }, attempt: 1, created_at: new Date() }
        : table === 'chat_turn as turn' ? source
          : table === 'chat_messages' ? { id: source.final_message_id, content: 'Reply.', created_at: new Date() } : undefined
      const q: any = { executeTakeFirst: async () => one(), executeTakeFirstOrThrow: async () => one(),
        execute: async () => table === 'agent_session_context_block'
          ? writes.filter(w => w.table === table).flatMap(w => w.value).filter(row => row.block_type === 'chat_memory_proposal_applied')
          : [] }
      for (const key of ['select', 'selectAll', 'innerJoin', 'where', 'orderBy', 'limit']) q[key] = () => q
      return q
    },
    insertInto: (table: string) => { const q: any = { values: (value: any) => { writes.push({ table, value }); return q }, onConflict: () => q, execute: async () => [] }; return q },
    updateTable: (table: string) => { const q: any = { set: (value: any) => { writes.push({ table, value }); return q }, where: () => q, execute: async () => [] }; return q } }
  return { db, writes }
}
/** Bound values of the job update, as the database would receive them. */
const failureLines = (writes: { table: string; value: any }[]) => writes.filter(w => w.table === 'prepared_job' && w.value.metrics_json)
  .flatMap(w => (w.value.metrics_json.toOperationNode().parameters as { value?: unknown }[]).map(p => p.value))
  .filter((value): value is string => typeof value === 'string' && value.startsWith('[')).map(value => JSON.parse(value))
const statementTimeout = () => Object.assign(new Error('canceling statement: SELECT PRIVATE sql text'), { code: '57014', detail: 'PRIVATE detail' })

beforeEach(() => {
  vi.clearAllMocks()
  m.order.length = 0
  m.active.mockResolvedValue(true)
  m.read.mockResolvedValue({ candidates: { sources: [], objects: [], memories: [], envelope: '' }, sourceScopes: [],
    modelResult: { model: 'fixture', proposals, rawArguments: proposals } })
  m.neighbors.mockResolvedValue([])
  m.outcomes.mockImplementation(async () => { m.order.push('receipts'); return { confirmed: 1, unconfirmed: 1 } })
  m.fail.mockImplementation(async () => { m.order.push('fail'); return 'retry_scheduled' })
  m.commit.mockImplementation(async ({ onCommitted }) => { onCommitted([{ ...stored }]); throw statementTimeout() })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

it('receipts what is already written and records the cause without any content', async () => {
  const { db, writes } = database()
  const result = await new ChatMemoryPassExecutor(db, vi.fn()).executeClaimed(lease)
  expect(result).toMatchObject({ completed: false, metrics: { memory_pass_status: 'retry_scheduled' } })
  expect(m.order).toEqual(['receipts', 'fail'])
  expect(m.outcomes).toHaveBeenCalledTimes(1)
  expect(m.outcomes.mock.calls[0]![1]).toMatchObject({ runId: id(10), proposals: proposals.entries })
  expect(m.outcomes.mock.calls[0]![1].entries.filter((entry: any) => entry.unit_id)).toHaveLength(1)
  const [line, ...others] = failureLines(writes)
  expect(others).toEqual([])
  expect(line).toEqual([{ attempt: 1, worker_release: 'a'.repeat(40), code: '57014', stage: 'commit',
    source_locations: expect.any(Array), failed_at: expect.any(String) }])
  expect(JSON.stringify([line, vi.mocked(console.error).mock.calls])).not.toContain('PRIVATE')
})

it('keeps the original cause and the retry when the receipt itself fails', async () => {
  m.outcomes.mockRejectedValueOnce(Object.assign(new Error('PRIVATE receipt text'), { code: '55P03' }))
  const { db, writes } = database()
  await new ChatMemoryPassExecutor(db, vi.fn()).executeClaimed(lease)
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({ retryAt: expect.any(Date),
    error: expect.objectContaining({ cause_code: '57014', failed_reason: '57014', retryable: true }) }))
  expect(failureLines(writes)[0]![0].code).toBe('57014')
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('PRIVATE')
})

it('writes neither a receipt nor a status when the lease is gone', async () => {
  m.commit.mockImplementation(async ({ onCommitted }) => {
    onCommitted([{ ...stored }]); m.active.mockResolvedValue(false); throw statementTimeout()
  })
  const { db, writes } = database()
  const result = await new ChatMemoryPassExecutor(db, vi.fn()).executeClaimed(lease)
  expect(result).toMatchObject({ completed: false, metrics: { memory_pass_status: 'unknown' } })
  expect(m.outcomes).not.toHaveBeenCalled()
  expect(m.fail).not.toHaveBeenCalled()
  expect(failureLines(writes)).toEqual([])
})

it('opens no receipt transaction when nothing was written', async () => {
  m.commit.mockImplementation(async () => { throw statementTimeout() })
  const { db, writes } = database()
  await new ChatMemoryPassExecutor(db, vi.fn()).executeClaimed(lease)
  expect(m.outcomes).not.toHaveBeenCalled()
  expect(failureLines(writes)[0]![0]).toMatchObject({ code: '57014', stage: 'commit' })
})

it.each([undefined, 'user', null])('settles the owner question and note separately for scope %s', async scope => {
  const { db, writes } = database()
  const actor = { tenantId: lease.tenantId, requestedByUserId: source.requested_by_user_id, threadId: source.thread_id,
    sessionId: source.agent_session_id, turnId: source.id, sourceRunId: metadata.source_run_id,
    userMessageId: source.user_message_id, replyMessageId: source.final_message_id }
  const sources = [
    { ref: 'u0', type: 'chat_message', role: 'user', id: actor.userMessageId, text: 'Stand?' },
    { ref: 'a0', type: 'chat_message', role: 'assistant', id: actor.replyMessageId, text: 'Reply.' },
  ] as const
  const question = { ref: 'q1', kind: 'user_asked', value: 'Stand?', language: 'de', relation: 'new',
    derivation: 'owner_statement', sources: [{ ref: 'u0', role: 'statement', quote: 'Stand?' }] }
  const note = { ref: '@result', kind: 'chat_note', subject: { type: 'chat_thread' }, value: 'Stand beantwortet.',
    language: 'de', relation: 'new', derivation: 'sara_note', wording: 'inferred',
    sources: [{ ref: 'a0', role: 'context', quote: 'Reply.' }], ...(scope === undefined ? {} : { scope }) }
  const response: Parameters<typeof readMemoryPassProposal>[0] = {
    assistant_message: { role: 'assistant', content: [] }, stop_reason: 'tool_calls', final_text: '', raw_response_summary: {},
    tool_calls: [{ id: 'call', name: 'memory_commit', arguments_json: { entries: [question, note] } }],
  }
  const parsed = readMemoryPassProposal(response, {
    source: actor, sources, withheld: { replies: new Set(), steps: new Set() },
  })
  m.read.mockResolvedValueOnce({ candidates: { sources, objects: [], memories: [], envelope: '' }, sourceScopes: [],
    modelResult: { model: 'fixture', proposals: parsed.argumentsJson, rawArguments: parsed.argumentsJson, invalidEntries: parsed.invalidEntries } })
  const journal = await vi.importActual<typeof import('./ChatMemoryPassProposalJournal')>('./ChatMemoryPassProposalJournal')
  m.outcomes.mockImplementationOnce(journal.appendMemoryPassProposalOutcomes)
  m.commit.mockImplementationOnce(async ({ arguments: args }) => ({
    entries: args.entries.map((entry: object, ordinal: number) => ({ ...entry, proposal_ordinal: ordinal,
      unit_id: id(20 + ordinal), action: 'stored', outcome: 'executed', activated: true })),
    question_no_store: 0, reply_promise_unbacked: false,
  }))
  // A refused entry goes back to the model once; here it has nothing to correct.
  const runner = vi.fn().mockResolvedValue({ rawArguments: { entries: [] } })
  const result = await new ChatMemoryPassExecutor(db, runner).executeClaimed(lease)
  const valid = scope === undefined
  expect(runner).toHaveBeenCalledTimes(valid ? 0 : 1)
  expect(m.commit).toHaveBeenCalledOnce()
  expect(m.commit.mock.calls[0]![0]).toMatchObject({ authority: { source: actor }, sources,
    arguments: { entries: valid ? [question, { ...note, ref: 'ra0', scope: 'thread' }] : [question] } })
  expect(result).toMatchObject({ completed: true, metrics: { memory_pass_status: 'completed',
    confirmation: { confirmed: valid ? 2 : 1, unconfirmed: 0, ...(valid ? {} : { not_saved: 1 }) } } })
  const receipt = writes.find(w => w.table === 'agent_session_step')!.value.result_json.tool_result
  expect(receipt.entries).toMatchObject([{ ref: 'q1', action: 'stored', unit_id: id(20) },
    valid ? { ref: 'ra0', action: 'stored', unit_id: id(21) } : { ref: '@result', action: 'unconfirmed', unit_id: null, not_saved: true }])
})

it('does not park a failed receipt as a resumable neighbor check', async () => {
  const { db } = database()
  m.commit.mockResolvedValueOnce({ entries: [stored], question_no_store: 0, reply_promise_unbacked: false })
  m.neighbors.mockImplementationOnce(async (_db, { onWait }) => {
    onWait({ jobs: [id(50)], objects: [], saved: [id(20)] })
    return []
  })
  const result = await new ChatMemoryPassExecutor(db, vi.fn()).executeClaimed(lease)
  expect(result).toMatchObject({ completed: false, metrics: { memory_pass_status: 'failed', memory_pass_reason: 'unconfirmed' } })
  expect(m.release).not.toHaveBeenCalled()
  expect(m.fail).toHaveBeenCalledWith(expect.objectContaining({ retryAt: null }))
})
