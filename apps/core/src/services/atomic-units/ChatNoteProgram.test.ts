import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatProgramMemoryStep } from '../../ai-employees/canonical/runtime/chatMemoryPassWire'
import type { MemoryCommitSource } from './MemoryCommitService'
import { readChatNoteProgram } from './ChatNoteProgram'

const wire = vi.hoisted(() => ({ rows: vi.fn(), grants: vi.fn() }))
vi.mock('../../ai-employees/canonical/runtime/chatMemoryPassWire', () => ({
  readChatProgramMemorySteps: wire.rows, chatProgramMemorySourcesCurrent: wire.grants,
}))

const scope = { tenantId: 'tenant', requestedByUserId: 'owner', threadId: 'private-test', turnId: 'turn',
  sessionId: 'session', sourceRunId: 'run', userMessageId: 'question', replyMessageId: 'answer' }
const assistant: MemoryCommitSource = { type: 'chat_message', role: 'assistant', ref: 'a0', id: 'answer',
  text: 'The first message arrived. The second is pending.', programDerived: ['p1', 'p2'] }
const selected = ['first message', 'second is pending'].map(quote => ({ source: assistant, quote }))
const offers: MemoryCommitSource[] = ['p1', 'p2'].map(ref => ({ type: 'agent_session_step', role: 'tool', ref,
  id: 'step-' + ref, text: 'original ' + ref, program: { replyId: 'answer', sourceRefs: [ref], reads: [] } }))
const rows: ChatProgramMemoryStep[] = offers.map(offer => ({ id: offer.id, runId: 'run', turnId: 'turn',
  userMessageId: 'question', agentId: 'agent', createdAt: new Date(0), replyId: 'answer',
  evidence: { sessionId: 'session', turnId: 'turn', sourceMessageId: 'question', reads: [], result: offer.text,
    sources: { sourceRefs: [offer.ref], wikiReads: [], noteBodies: [], dealReceipts: [] } } }))
const db = {} as Parameters<typeof readChatNoteProgram>[0]

describe('current reply program lineage for SARA notes', () => {
  beforeEach(() => {
    wire.rows.mockReset().mockResolvedValue(rows)
    wire.grants.mockReset().mockResolvedValue(true)
  })

  it('pins every step once on the current run and rechecks every grant before commit', async () => {
    const bound = await readChatNoteProgram(db, scope, selected, offers)
    expect(bound?.lineage).toEqual(new Map([['run', { thread_id: 'private-test', session_id: 'session',
      steps: [{ step_id: 'step-p1', reply_id: 'answer' }, { step_id: 'step-p2', reply_id: 'answer' }] }]]))
    expect(wire.rows).toHaveBeenCalledWith(db, scope, ['answer'])
    expect(wire.grants).toHaveBeenCalledTimes(2)
    wire.grants.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await bound!.current(db)).toBe(false)
    expect(wire.grants).toHaveBeenCalledTimes(4)
  })

  it('never recovers a wrong quote from another offered message', async () => {
    const other = { ...assistant, id: 'other', ref: 'a1', text: 'not in this reply' }
    expect(await readChatNoteProgram(db, scope, [{ source: assistant, quote: other.text }], [...offers, other])).toBeUndefined()
    expect(wire.rows).not.toHaveBeenCalled()
  })

  it('rejects withheld, mismatched and duplicate program offers', async () => {
    for (const invalid of [offers.slice(1), [offers[0]!, { ...offers[1]!, id: offers[0]!.id }],
      [offers[0]!, { ...offers[1]!, program: { ...offers[1]!.program!, replyId: 'other' } }]]) {
      expect(await readChatNoteProgram(db, scope, selected, invalid)).toBeUndefined()
    }
    expect(wire.rows).not.toHaveBeenCalled()
  })

  it('refuses partial, foreign, stale or redirected step sets even after initial admission', async () => {
    const bound = await readChatNoteProgram(db, scope, selected, offers)
    for (const invalid of [rows.slice(1), [...rows, { ...rows[0]!, id: 'extra' }], [rows[0], rows[0]],
      ...[{ runId: 'old' }, { turnId: 'other' }, { userMessageId: 'other' }, { replyId: 'other' },
        { evidence: null }, { evidence: { ...rows[0]!.evidence!, result: 'changed' } }]
        .map(change => [{ ...rows[0], ...change }, rows[1]])]) {
      wire.rows.mockResolvedValue(invalid)
      expect(await readChatNoteProgram(db, scope, selected, offers)).toBeUndefined()
      expect(await bound!.current(db)).toBe(false)
    }
  })
})
