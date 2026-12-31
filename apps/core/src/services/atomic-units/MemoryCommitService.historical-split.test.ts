import { describe, expect, it, vi } from 'vitest'

vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({ GovernedChatAtomicUnitMaterializer: class {} }))
vi.mock('./KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class {} }))
vi.mock('./KnowledgeWorkingNoteService', () => ({ KnowledgeWorkingNoteService: class {} }))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: vi.fn() }))
vi.mock('./KnowledgePreferenceService', () => ({ KnowledgePreferenceService: class {} }))
vi.mock('../chat/memory-pass/ChatMemoryPassAuthority', () => ({ readMemoryPassOwnerSource: vi.fn(), requireChatMemoryPassAuthority: vi.fn() }))

import { historicalChatNoteSplitGroups, type MemoryCommitProposal } from './MemoryCommitService'
import type { HistoricalSplitOriginal } from '../chat/memory-pass/ChatMemoryPassHistoricalSplit'

const unitId = '11111111-1111-4111-8111-111111111111'
const original = (changes: Partial<HistoricalSplitOriginal> = {}): HistoricalSplitOriginal => ({
  ref: 'n1', unitId, value: 'TEST first statement. TEST second statement.', observedAt: '2026-11-16T12:00:00.000Z',
  sensitivity: 'internal', quoteOrigin: 'original_source', inheritedSources: [],
  sources: [{ ref: 'n1s1', id: '22222222-2222-4222-8222-222222222222', type: 'email_message', role: 'mail',
    text: 'TEST first statement. TEST second statement.' }], ...changes,
})
const parts = (sourceRef = 'n1s1'): MemoryCommitProposal[] => ['TEST first statement.', 'TEST second statement.']
  .map((value, index) => ({ ref: `n1p${index + 1}`, kind: 'chat_note', subject: { type: 'chat_thread' }, scope: 'thread',
    language: 'en', derivation: 'sara_note', wording: 'inferred', relation: 'new', value,
    sources: [{ ref: sourceRef, role: 'context', quote: value }] }))
const groups = (entries: MemoryCommitProposal[], originals: HistoricalSplitOriginal[] = [original()]) =>
  historicalChatNoteSplitGroups({ entries }, originals)
const quoteError = { ref: 'n1p1', error_code: 'CHAT_NOTE_SPLIT_QUOTE_INVALID' }

describe('historical scratchpad split quote admission', () => {
  it('accepts exact quotes from the original note’s own source', () => {
    expect(groups(parts())[0]!.quoteErrors).toEqual([])
  })

  it('flags a quote absent from the selected original source', () => {
    const entries = parts()
    entries[0]!.sources[0]!.quote = 'TEST rewritten statement.'
    expect(groups(entries)[0]!.quoteErrors).toEqual([quoteError])
  })

  it('flags a quote using a source offered only for another original', () => {
    const second = original({ ref: 'n2', unitId: '33333333-3333-4333-8333-333333333333',
      value: 'TEST unchanged original.', sources: [{ ref: 'n2s1', id: '44444444-4444-4444-8444-444444444444',
        type: 'email_message', role: 'mail', text: 'TEST first statement.' }] })
    const entries = parts()
    entries[0]!.sources[0]!.ref = 'n2s1'
    entries.push({ ...entries[0]!, ref: 'n2p1', value: second.value,
      sources: [{ ref: 'n2s1', role: 'context', quote: 'TEST first statement.' }] })
    expect(groups(entries, [original(), second])[0]!.quoteErrors).toEqual([quoteError])
  })

  it('accepts an earlier-note fallback only for an exact span of that original note', () => {
    const fallback = original({ quoteOrigin: 'earlier_note', sources: [{ ref: 'n1s1', id: unitId,
      type: 'atomic_unit', role: 'assistant', text: 'TEST first statement. TEST second statement. TEST outside original.' }] })
    expect(groups(parts(), [fallback])[0]!.quoteErrors).toEqual([])
    const entries = parts()
    entries[0]!.sources[0]!.quote = 'TEST outside original.'
    expect(groups(entries, [fallback])[0]!.quoteErrors).toEqual([quoteError])
  })

  it('flags earlier-note evidence when a resolvable original source exists', () => {
    const resolved = original({ sources: [{ ref: 'n1s1', id: unitId, type: 'atomic_unit', role: 'assistant',
      text: 'TEST first statement. TEST second statement.' }] })
    expect(groups(parts(), [resolved])[0]!.quoteErrors).toEqual([
      quoteError, { ref: 'n1p2', error_code: 'CHAT_NOTE_SPLIT_QUOTE_INVALID' },
    ])
  })
})
