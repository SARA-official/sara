import { expect, it, vi } from 'vitest'
import { readMissingTargetMemories } from './ChatMemoryPassCandidateBlock'
import type { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'

const actor = { tenantId: 'private-workspace', requestedByUserId: 'reader' }
const metadata = Array.from({ length: 638 }, (_, i) => ({
  id: 'target-' + i, subject_type: 'user', scope_type: i === 0 ? 'chat_thread' : 'user',
}))

it('loads 638 targets together and admits only active, typed, fully sourced receipts in metadata order', async () => {
  const valid = { activated: true, source_state: 'available', sources_available: 1, sources_total: 1,
    value: { type: 'string', value: 'A supported fact' }, observed_at: '2026-12-23T09:10:00Z',
    label_key: 'chat.source_fact', unit_type: 'observation', assessment: { authority_class: 'source_explicit' },
    lineage: { evidence_refs: [{ object_type: 'chat_message', object_id: 'message' }] } }
  const readReceiptUnits = vi.fn(async () => new Map<string, unknown>([
    ['target-637', valid], ['target-4', { ...valid, value: null }],
    ['target-3', { ...valid, sources_available: 0 }], ['target-2', { ...valid, source_state: 'inactive' }],
    ['target-1', { ...valid, activated: false }], ['target-0', valid], ['not-requested', valid],
  ]))
  const reader = { readReceiptUnits } as unknown as Pick<KnowledgeRetractionService, 'readReceiptUnits'>
  expect(await readMissingTargetMemories(reader, actor, [])).toEqual([])
  expect(readReceiptUnits).not.toHaveBeenCalled()
  const result = await readMissingTargetMemories(reader, actor, metadata)
  expect(readReceiptUnits).toHaveBeenCalledTimes(1)
  expect(readReceiptUnits).toHaveBeenCalledWith(
    { tenantId: actor.tenantId, userId: actor.requestedByUserId }, metadata.map(unit => unit.id), undefined, true)
  expect(result.map(item => [item.unitId, item.scope])).toEqual([['target-0', 'thread'], ['target-637', 'user']])
  expect(result[0]?.evidenceRefs).toEqual([{ objectType: 'chat_message', objectId: 'message' }])
})

it('propagates receipt errors instead of claiming no matching memories', async () => {
  const error = new Error('receipt read failed')
  await expect(readMissingTargetMemories({ readReceiptUnits: async () => { throw error } }, actor, metadata))
    .rejects.toBe(error)
})
