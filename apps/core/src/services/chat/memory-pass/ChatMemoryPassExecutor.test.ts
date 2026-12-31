import { describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatMemoryPassModelResult } from './ChatMemoryPassModel'

const { extendLease, hasActiveLease, fail, access } = vi.hoisted(() => ({
  extendLease: vi.fn(), hasActiveLease: vi.fn(), fail: vi.fn(), access: vi.fn(),
}))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({
  PreparedWorkLedgerService: class { extendLease = extendLease; hasActiveLease = hasActiveLease; fail = fail },
}))
vi.mock('../../TenantAccessService', () => ({ TenantAccessService: class { resolveTenantContextFresh = access } }))
vi.mock('./ChatMemoryPassTrigger', () => ({
  CHAT_MEMORY_PASS_VARIANT: 'chat_memory_pass', chatMemoryPassRunId: () => 'pass-run',
  readChatMemoryPassFlags: async () => ({ enabled: true, dry_run: false, catalog_variant: true }),
}))
// This lease-only test must not load retrieval/provider/plugin-contract dependencies.
vi.mock('./ChatMemoryPassCandidateBlock', () => ({ buildChatMemoryPassCandidateBlock: vi.fn() }))
import { ChatMemoryPassExecutor, memoryPassRelationOutcomes } from './ChatMemoryPassExecutor'

describe('memory pass lease fence', () => {
  it('stops a stale attempt before reading source data or persisting a receipt', async () => {
    extendLease.mockResolvedValueOnce(null)
    const db = { selectFrom: vi.fn(), transaction: vi.fn() }
    const result = await new ChatMemoryPassExecutor(db as unknown as Kysely<Database>).executeClaimed({
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      preparedJobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', workerId: 'stale-worker', leaseGeneration: 1,
    })
    expect(result.completed).toBe(false)
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })
})

describe('memory pass conflict retry settlement', () => {
  it.each(['55P03', '40001', '40P01', '57014'].flatMap(code => [1, 2].map(attempt => ({ code, attempt }))))(
    'schedules the complete pass again for $code attempt $attempt despite provider-start marker', async ({ code, attempt }) => {
      const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const source = { id: 'turn', agent_session_id: 'session', thread_id: 'thread',
        requested_by_user_id: 'owner', owner_user_id: 'owner', final_message_id: 'reply', user_message_id: 'message' }
      const job = { id: 'job', source_job_id: 'turn', attempt, max_attempts: 3,
        metrics_json: { memory_pass: { source_run_id: runId, session_id: 'session', thread_id: 'thread',
          requested_by_user_id: 'owner', reply_message_id: 'reply', user_message_id: 'message' } } }
      const db: any = {
        selectFrom: (table: string) => {
          const q: any = { selectAll: () => q, select: () => q, innerJoin: () => q, where: () => q,
            executeTakeFirst: async () => table === 'prepared_job' ? job : source }
          return q
        },
        transaction: () => ({ execute: async (run: (trx: unknown) => unknown) => run(db) }),
      }
      extendLease.mockResolvedValue(true)
      hasActiveLease.mockResolvedValue(true)
      fail.mockReset().mockResolvedValue('retry_scheduled')
      access.mockRejectedValue(Object.assign(new Error('private SQL text'), { code, providerCallStarted: true }))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const before = Date.now()
        const result = await new ChatMemoryPassExecutor(db).executeClaimed({
          tenantId: 'tenant', preparedJobId: 'job', workerId: 'worker', leaseGeneration: 1,
        })
        expect(result).toMatchObject({ completed: false, metrics: { memory_pass_status: 'retry_scheduled' } })
        expect(fail).toHaveBeenCalledOnce()
        const settled = fail.mock.calls[0][0]
        expect(settled.error).toMatchObject({ cause_code: code, retryable: true })
        expect(settled.retryAt.getTime()).toBeGreaterThanOrEqual(before + 1000 * 2 ** (attempt - 1))
        expect(settled.retryAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000 * 2 ** (attempt - 1))
      } finally { log.mockRestore() }
    })
})

describe('memory pass writer outcome journal', () => {
  const accepted = { ref: 'u0', unit_id: 'unit', outcome: 'executed', action: 'stored' }
  const ambiguous = { evidence_status: 'unbelegt', reason: 'WRITER_NO_RESULT', writer_error_code: 'AMBIGUOUS_PROPOSAL_REF' }
  const cases: Array<{
    label: string
    proposals: unknown[]
    entries: unknown[]
    invalidEntries?: ChatMemoryPassModelResult['invalidEntries']
    journalRunId: string
    applied?: Array<[ordinal: number, unitId: string]>
    unconfirmedOrdinals?: number[]
    pending: unknown[]
  }> = [
    {
      label: 'a writer rejection',
      proposals: [{ ref: 'u0', value: 'accepted' }, { ref: 'u1', value: 'rejected' }],
      entries: [accepted, { ref: 'u1', unit_id: null, outcome: 'rejected', action: 'rejected', error_code: 'INSTRUCTION_REQUIRED' }],
      journalRunId: 'run',
      pending: [{ proposal_ref: 'u1', evidence_status: 'unbelegt', reason: 'WRITER_REJECTED', writer_error_code: 'INSTRUCTION_REQUIRED' }],
    },
    {
      label: 'three missing or shared references',
      proposals: [{ ref: 'u0' }, { value: 'missing' }, { ref: 'u1', value: 'first' }, { ref: 'u1', value: 'second' }],
      entries: [accepted, { ...accepted, ref: 'u1' }],
      journalRunId: 'run',
      pending: [
        { ...ambiguous, run_id: 'run', proposal_ordinal: 1, proposal: { value: 'missing' } },
        { ...ambiguous, run_id: 'run', proposal_ordinal: 2, proposal: { ref: 'u1', value: 'first' } },
        { ...ambiguous, run_id: 'run', proposal_ordinal: 3, proposal: { ref: 'u1', value: 'second' } },
      ],
    },
    {
      label: 'two stored proposals sharing a reference and one rejected proposal',
      proposals: [{ ref: 'u0', value: 'first' }, { ref: 'u0', value: 'second' }, { ref: 'u1', value: 'rejected' }],
      entries: [
        { ...accepted, proposal_ordinal: 1, unit_id: 'second-unit' },
        { ...accepted, proposal_ordinal: 0, ref: 'u0q', unit_id: 'question-unit' },
        { ...accepted, proposal_ordinal: 0, unit_id: 'first-unit' },
        { ...accepted, proposal_ordinal: 0, unit_id: 'effect-unit' },
        { ref: 'u1', proposal_ordinal: 2, unit_id: null, outcome: 'rejected', action: 'rejected', error_code: 'INSTRUCTION_REQUIRED' },
      ],
      journalRunId: 'run',
      applied: [[0, 'first-unit'], [1, 'second-unit']],
      pending: [{ run_id: 'run', proposal_ordinal: 2, proposal_ref: 'u1', evidence_status: 'unbelegt',
        reason: 'WRITER_REJECTED', writer_error_code: 'INSTRUCTION_REQUIRED' }],
    },
    {
      label: 'two identical proposals already retained as unconfirmed',
      proposals: [{ ref: 'u0', value: 'unconfirmed' }, { ref: 'u0', value: 'unconfirmed' }],
      entries: [0, 1].map(proposal_ordinal => ({
        ref: 'u0', proposal_ordinal, unit_id: null, outcome: 'unconfirmed', action: 'unconfirmed',
      })),
      journalRunId: 'run',
      applied: [],
      unconfirmedOrdinals: [0, 1],
      pending: [0, 1].map(proposal_ordinal => ({
        run_id: 'run', proposal_ordinal, evidence_status: 'unbelegt', reason: 'MEMORY_SUBJECT_UNVERIFIED',
      })),
    },
    {
      label: 'schema-invalid proposals recovered from a saved journal',
      proposals: [{ ref: 'u0' }, { ref: 'u1' }],
      entries: [accepted, { ...accepted, ref: 'u1' }],
      invalidEntries: [
        { proposal: { value: 'missing' }, fields: ['entries.0.ref:invalid_type'], ordinal: 0 },
        { proposal: { ref: 'u1' }, fields: ['entries.1.kind:invalid_type'], ordinal: 1 },
        { proposal: { ref: 'u2' }, fields: ['entries.2.kind:invalid_type'], ordinal: 2 },
      ],
      journalRunId: 'checkpoint-run',
      pending: [
        { ...ambiguous, run_id: 'checkpoint-run', proposal_ordinal: 1, proposal_ref: 'u1' },
        { ...ambiguous, run_id: 'checkpoint-run', proposal_ordinal: 2, fields: ['entries.0.ref:invalid_type'] },
        { ...ambiguous, run_id: 'checkpoint-run', proposal_ordinal: 3, fields: ['entries.1.kind:invalid_type'] },
        { run_id: 'run', proposal_ref: 'u2', reason: 'ENTRY_SCHEMA_INVALID', fields: ['entries.2.kind:invalid_type'] },
      ],
    },
    {
      label: 'an unconfirmed decision with a writer error code and a shared reference',
      proposals: [{ ref: 'u0', value: 'accepted' }, { ref: 'u0', value: 'unconfirmed decision' }],
      entries: [
        { ...accepted, proposal_ordinal: 0 },
        { ref: 'u0', proposal_ordinal: 1, unit_id: null, outcome: 'unconfirmed', action: 'unconfirmed',
          error_code: 'AGREEMENT_JUDGMENT_UNAVAILABLE' },
      ],
      journalRunId: 'run',
      pending: [{ run_id: 'run', proposal_ordinal: 1, proposal_ref: 'u0', evidence_status: 'unbelegt',
        reason: 'WRITER_REJECTED', writer_error_code: 'AGREEMENT_JUDGMENT_UNAVAILABLE' }],
    },
  ]

  it.each(cases)('settles $label once on replay', async ({
    proposals, entries, invalidEntries, journalRunId, applied = [[0, accepted.unit_id]], unconfirmedOrdinals = [], pending,
  }) => {
    const { appendMemoryPassProposalOutcomes, appendMemoryPassUnverifiedSubject, appendMemoryPassWriterRejections, memoryPassProposalId } = await import('./ChatMemoryPassProposalJournal')
    const { runWithDatabaseTenantContext } = await import('../../DatabaseTenantContext')
    const source = { tenantId: 'tenant', requestedByUserId: 'owner', sessionId: 'session' } as any
    const rows = new Map<string, any>()
    const db: any = {
      isTransaction: true,
      insertInto: () => ({ values: (values: any) => ({ onConflict: (fn: any) => {
        fn({ column: () => ({ doNothing: () => null }) })
        return { execute: async () => { for (const row of Array.isArray(values) ? values : [values]) if (!rows.has(row.id)) rows.set(row.id, row) } }
      } }) }),
      selectFrom: () => {
        const q: any = { select: () => q, where: () => q, execute: async () => [...rows.values()] }
        return q
      },
    }
    await runWithDatabaseTenantContext({ tenantId: 'tenant', userId: 'owner' }, async () => {
      for (let i = 0; i < 2; i++) {
        for (const ordinal of unconfirmedOrdinals) {
          await appendMemoryPassUnverifiedSubject(db, { source, runId: journalRunId, proposal: proposals[ordinal],
            reason: 'MEMORY_SUBJECT_UNVERIFIED', journalOrdinal: ordinal })
        }
        await appendMemoryPassProposalOutcomes(db, {
          tenantId: 'tenant', sessionId: 'session', runId: journalRunId, proposals, invalidEntries, entries: entries as any,
        })
        await appendMemoryPassWriterRejections(db, {
          source, runId: 'run', journalRunId, proposals, invalidEntries, entries: entries as any,
        })
      }
    })
    const saved = [...rows.values()]
    expect(saved.filter(row => row.block_type === 'chat_memory_proposal_applied').map(row => [
      row.metadata.proposal_ordinal, row.metadata.proposal_id, row.metadata.unit_id,
    ])).toEqual(applied.map(([ordinal, unitId]) => [ordinal, memoryPassProposalId('tenant', journalRunId, ordinal), unitId]))
    expect(saved.filter(row => row.block_type === 'chat_memory_proposal_pending').map(row => row.metadata))
      .toMatchObject(pending)
  })
})

it('accounts for every memory relation by proposal ordinal, including repeated mentions and lost decisions', () => {
  const proposals = [
    { ref: 'a', subject: { type: 'company' }, subject_mentions: [{}, {}], relation: 'updates' },
    { ref: 'a', relation: 'same_as' },
    { ref: 'b', relation: 'updates' },
  ]
  const common = { kind: 'fact', value: '', derivation: 'owner_statement', wording: 'literal', sources: [],
    subject: { type: 'company', label: '', resolved: false }, instruction_message_id: null }
  const entries: Parameters<typeof memoryPassRelationOutcomes>[2] = [
    { ...common, ref: 'a', proposal_ordinal: 1, relation: 'same_as', action: 'unchanged', outcome: 'executed_no_effect',
      unit_id: 'prior', target_unit_id: 'prior' },
    { ...common, ref: 'a', proposal_ordinal: 0, relation: 'updates', action: 'updated', outcome: 'executed', unit_id: 'new',
      target_unit_id: 'old', relation_outcomes: [
        { kind: 'about', outcome: 'rejected', reason_code: 'subject_parked' },
        { kind: 'subject_unresolved', outcome: 'accepted', reason_code: 'subject_parked' },
        { kind: 'also_about', outcome: 'accepted', reason_code: 'subject_linked' },
        { kind: 'also_about', outcome: 'rejected', reason_code: 'subject_filtered' },
        { kind: 'updates', outcome: 'rejected', reason_code: 'target_preserved' },
      ] },
  ]
  const invalid = [{ proposal: { ref: 'a', relation: 'same_as' }, fields: ['target'], ordinal: 3 }]
  expect(memoryPassRelationOutcomes(proposals, invalid, entries, false)
    .map(row => [row.proposal_ordinal, row.kind, row.outcome, row.reason_code])).toEqual([
    [0, 'about', 'rejected', 'subject_parked'],
    [0, 'also_about', 'accepted', 'subject_linked'],
    [0, 'also_about', 'rejected', 'subject_filtered'],
    [0, 'subject_unresolved', 'accepted', 'subject_parked'],
    [0, 'updates', 'rejected', 'target_preserved'],
    [1, 'same_as', 'accepted', 'target_confirmed'],
    [2, 'updates', 'lost', 'writer_no_result'],
    [3, 'same_as', 'rejected', 'entry_schema_invalid'],
  ])
})
