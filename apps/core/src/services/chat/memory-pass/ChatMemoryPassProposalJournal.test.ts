import { describe, expect, it } from 'vitest'
import { appendMemoryPassProposalOutcomes, invalidEntryCode, hasCompleteMemoryReceipt, incompleteMemoryReceipt } from './ChatMemoryPassProposalJournal'

// Round-trip the journal acknowledgement. Never infer confirmation from the job status.
function journal(drop = false, change?: Record<string, unknown>) {
  type Row = { metadata: Record<string, unknown> }
  let rows: Row[] = []
  const query = { insertInto: () => query, values: (v: Row[]) => { rows = v; return query },
    onConflict: () => query, selectFrom: () => query, select: () => query, where: () => query,
    execute: async () => drop ? [] : rows.map(row => ({ ...row, metadata: { ...row.metadata, ...change } })) }
  return query as unknown as Parameters<typeof appendMemoryPassProposalOutcomes>[0]
}
const scope = { tenantId: 'tenant', sessionId: 'session', runId: 'run', invalidEntries: [] }
type Entries = Parameters<typeof appendMemoryPassProposalOutcomes>[1]['entries']
const proposals = [{ ref: 'a', kind: 'user_asked' }, { ref: 'b', kind: 'fact' }, { ref: 'c', kind: 'chat_note' }]
const saved = (ref: string, proposal_ordinal: number): Entries[number] => ({
  kind: proposals[proposal_ordinal]!.kind, value: 'sample', derivation: 'explicit', wording: 'quoted', relation: 'new',
  target_unit_id: null, sources: [], subject: { type: 'user', label: 'User', resolved: true }, instruction_message_id: null,
  ref, proposal_ordinal, outcome: 'executed', unit_id: 'stored-' + ref, action: 'stored',
})
describe('memory pass receipts', () => {
  it('counts a quote the source does not hold apart from a malformed entry', () => {
    expect(invalidEntryCode({ fields: ['entries.1.sources.0.quote:quote_not_in_source'] })).toBe('CHAT_NOTE_QUOTE_NOT_IN_SOURCE')
    expect(invalidEntryCode({ fields: ['entries.1.kind:invalid_type'] })).toBe('ENTRY_SCHEMA_INVALID')
  })
  it('keeps the two acknowledged siblings of a rejected mail fact and detects a missing writer result', async () => {
    const pair = [saved('c', 2), saved('a', 0)]
    const rejected: Entries[number] = { ...saved('b', 1), action: 'rejected', outcome: 'rejected', unit_id: null }
    for (const entries of [pair, [...pair, rejected]]) {
      const confirmation = await appendMemoryPassProposalOutcomes(journal(), { ...scope, proposals, entries })
      expect(confirmation).toEqual({ confirmed: 2, unconfirmed: 1 })
      expect(incompleteMemoryReceipt({ confirmation }, entries)).toBe(true)
    }
  })
  it('excludes a deliberate no-store and accepts only a verified applied receipt', async () => {
    const input = { ...scope, proposals: [proposals[0], { kind: 'question_no_store' }], entries: [saved('a', 0)] }
    await expect(appendMemoryPassProposalOutcomes(journal(), input)).resolves.toEqual({ confirmed: 1, unconfirmed: 0 })
    await expect(appendMemoryPassProposalOutcomes(journal(true), input)).rejects.toThrow('MEMORY_PASS_PROPOSAL_APPLY_CONFLICT')
  })
  it('does not count a different proposal, run or unit as the acknowledgement', async () => {
    const input = { ...scope, proposals, entries: [saved('a', 0)] }
    for (const change of [{ run_id: 'other' }, { proposal_id: 'other' }, { proposal_ordinal: 1 }, { unit_id: 'other' }])
      await expect(appendMemoryPassProposalOutcomes(journal(false, change), input)).rejects.toThrow('MEMORY_PASS_PROPOSAL_APPLY_CONFLICT')
  })
  it('requires an actual topic number and keeps ambiguous legacy refs unconfirmed', async () => {
    const restored = { ...saved('a', 0), unit_id: null, action: 'unchanged' as const, outcome: 'executed_no_effect' as const }
    const input = { ...scope, proposals: [proposals[0]] }
    await expect(appendMemoryPassProposalOutcomes(journal(), { ...input, entries: [
      { ...restored, topic_capture: { state: 'already_called' } },
    ] })).resolves.toEqual({ confirmed: 0, unconfirmed: 1 })
    await expect(appendMemoryPassProposalOutcomes(journal(), { ...input, entries: [
      { ...restored, topic_capture: { state: 'merged', number: '42' } },
    ] })).resolves.toEqual({ confirmed: 1, unconfirmed: 0 })
    await expect(appendMemoryPassProposalOutcomes(journal(), { ...scope, proposals: [proposals[0], proposals[0]],
      entries: [{ ...saved('a', 0), proposal_ordinal: undefined }] })).resolves.toEqual({ confirmed: 0, unconfirmed: 2 })
    expect(incompleteMemoryReceipt({ reason: 'unconfirmed' }, [])).toBe(true)
  })
  it('requires complete, consistent stored receipts on restart, including explicit zeroes', () => {
    const pass = { status: 'completed', reason: 'committed', entries_proposed: 2, question_no_store: 1,
      confirmation: { confirmed: 1, unconfirmed: 0 } }
    const proposed = [proposals[0], { kind: 'question_no_store' }]
    expect(hasCompleteMemoryReceipt(pass, [saved('a', 0)], proposed)).toBe(true)
    expect(hasCompleteMemoryReceipt(pass, [], proposed)).toBe(false)
    expect(hasCompleteMemoryReceipt({}, undefined, undefined)).toBe(false)
    expect(hasCompleteMemoryReceipt({ ...pass, confirmation: undefined }, [saved('a', 0)], proposed)).toBe(false)
    expect(hasCompleteMemoryReceipt({ ...pass, entries_proposed: 3 }, [saved('a', 0)], proposed)).toBe(false)
    expect(hasCompleteMemoryReceipt({ ...pass, entries_proposed: 0, question_no_store: 0,
      confirmation: { confirmed: 0, unconfirmed: 0 } }, [], [])).toBe(true)
    const both = { ...pass, question_no_store: 0, confirmation: { confirmed: 2, unconfirmed: 0 } }
    const pair = proposals.slice(0, 2)
    expect(hasCompleteMemoryReceipt(both, [saved('a', 0), saved('a', 0)], pair)).toBe(false)
    expect(hasCompleteMemoryReceipt(both, [saved('a', 0), { ...saved('b', 1), proposal_ordinal: 17 }], pair)).toBe(false)
    expect(hasCompleteMemoryReceipt(both, [saved('b', 1), saved('a', 0), saved('a-extra', 0)], pair)).toBe(true)
    expect(hasCompleteMemoryReceipt({ ...pass, status: 'failed', failure_code: 'OTHER' }, [saved('a', 0)], proposed)).toBe(false)
  })
  it('retains failed secondaries, incomplete pages and refused calls at settlement and recovery', () => {
    const pass = { confirmation: { confirmed: 1, unconfirmed: 0 } }
    expect(incompleteMemoryReceipt(pass, [saved('a', 0)])).toBe(false)
    expect(incompleteMemoryReceipt(pass, [saved('a', 0), { outcome: 'unconfirmed' }])).toBe(true)
    expect(incompleteMemoryReceipt({ refused_tool_calls: ['unsupported'] }, [])).toBe(true)
    expect(incompleteMemoryReceipt({ pages_incomplete: true }, [])).toBe(true)
  })
})
