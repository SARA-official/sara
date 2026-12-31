import { withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  presentation: vi.fn(), commitPresentation: vi.fn(), knowledge: vi.fn(), commitKnowledge: vi.fn(),
  arrival: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => null }))
vi.mock('../toolbroker/runtime', () => ({ getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }) }))
vi.mock('../settings/upload-limits', async (original) => ({ ...await original<object>(),
  chatUploadLimitsService: { getTenantPolicy: async () => ({ effective: { maxFilesPerMessage: 10, maxAggregateBytes: 1_000_000 } }) },
}))
vi.mock('./chat/PresentationCompletionDeliveryService', () => ({
  lockPresentationCompletionMessage: mocks.presentation, commitPresentationCompletionMessage: mocks.commitPresentation,
}))
vi.mock('./chat/ChatTurnLifecycleService', () => ({
  lockChatKnowledgeMessage: mocks.knowledge, commitChatKnowledgeMessage: mocks.commitKnowledge,
}))
vi.mock('./prepared-work/PreparedRetrievalPipelineService', () => ({ ensurePreparedRetrievalArrival: mocks.arrival }))

import { ChatService } from './ChatService'

const authority = { tenantId: 'tenant', turnId: '', sessionId: 'session', runId: 'wake',
  toolCallId: 'writer', leaseOwner: 'worker', leaseGeneration: 2 }
const presentation = { jobs: [{ id: 'deck-1' }, { id: 'deck-2' }], existingMessageId: null }
const knowledge = { marker: { id: 'knowledge-marker' }, scope: { chat_turn_id: 'origin-turn' },
  sourceOrigins: [], details: 'Source details', existingMessageId: null }
const message = { role: 'assistant' as const, content: 'Both decks are ready.',
  agent_session_id: 'session', agent_session_run_id: 'wake' }

// Exercise the real message transaction and its port selection. The existing receipt service
// tests own lease/job authorization; here both grants intentionally coexist to reproduce the bug.
function fixture(claimedKnowledge = false) {
  const inserted: any[] = [], selected: string[] = []
  const saved = { ...message, id: 'already-committed', thread_id: 'thread', created_at: new Date(),
    semantic_type: 'plain', message_params: {}, sources: [], used_snippets: [], ai_context_enabled: false }
  const db: any = {
    transaction: () => ({ execute: async (work: (trx: any) => unknown) => work(db) }),
    selectFrom: (table: string) => {
      selected.push(table)
      const row = table === 'chat_messages' ? saved : claimedKnowledge ? { id: 'knowledge-marker' } : undefined
      const q: any = { executeTakeFirst: async () => row, executeTakeFirstOrThrow: async () => {
        if (!row) throw new Error('Missing row'); return row
      } }
      for (const key of ['select', 'selectAll', 'where']) q[key] = () => q
      return q
    },
    insertInto: (table: string) => {
      let value: any
      const q: any = { values: (v: any) => { value = v; return q }, returningAll: () => q,
        executeTakeFirstOrThrow: async () => { expect(table).toBe('chat_messages'); inserted.push(value); return { ...value, ai_context_enabled: false } } }
      return q
    },
    updateTable: () => { const q: any = { set: () => q, where: () => q, execute: async () => [] }; return q },
  }
  const service = new ChatService(db)
  const write = (details?: string, auth: typeof authority | undefined = authority) => service.createMessage(
    'thread', 'tenant', message, 'user', { preloadedThread: { id: 'thread', tenant_id: 'tenant' },
      presentationCompletionAuthority: auth, ...(details ? { knowledgeContinuationDetails: details } : {}) })
  return { db, inserted, selected, write }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.presentation.mockReset().mockResolvedValue(presentation)
  mocks.knowledge.mockReset().mockResolvedValue(knowledge)
  mocks.commitPresentation.mockReset().mockResolvedValue(undefined)
  mocks.commitKnowledge.mockReset().mockResolvedValue(undefined)
})

describe('ChatService presentation completion ownership', () => {
  it('quits both own receipts with the inserted message, stores Details and leaves a coalesced knowledge marker untouched', async () => {
    const f = fixture(true)
    const result = await f.write('Measured presentation omissions')
    expect(f.inserted).toHaveLength(1)
    expect(f.inserted[0].message_params).toEqual({ details: 'Measured presentation omissions' })
    expect(f.inserted[0].content).toBe(message.content)
    expect(mocks.presentation).toHaveBeenCalledWith(f.db, expect.objectContaining({ tenantId: 'tenant', threadId: 'thread', authority }))
    expect(mocks.commitPresentation).toHaveBeenCalledWith(f.db, expect.objectContaining({
      tenantId: 'tenant', sessionId: 'session', runId: 'wake', messageId: result.id, fence: presentation,
    }))
    expect(mocks.knowledge).not.toHaveBeenCalled()
    expect(mocks.commitKnowledge).not.toHaveBeenCalled()
    expect(f.selected).not.toContain('agent_session_pending_event')
    expect(f.inserted[0].message_params.sara_writer_source).toBeUndefined()
  })

  it('does not require Details for an authorized presentation completion', async () => {
    const f = fixture(); await f.write()
    expect(f.inserted[0].message_params).toEqual({})
    expect(mocks.commitPresentation).toHaveBeenCalledOnce()
  })

  it('returns the exact existing presentation message without a duplicate insert or a knowledge write', async () => {
    mocks.presentation.mockResolvedValueOnce({ ...presentation, existingMessageId: 'already-committed' })
    const f = fixture(true); const result = await f.write('Details')
    expect(result.id).toBe('already-committed')
    expect(f.inserted).toEqual([])
    expect(mocks.commitPresentation).not.toHaveBeenCalled()
    expect(mocks.knowledge).not.toHaveBeenCalled()
    expect(mocks.commitKnowledge).not.toHaveBeenCalled()
  })

  it('does not fall through to knowledge or insert when the presentation authority is fenced', async () => {
    mocks.presentation.mockRejectedValueOnce(new Error('PRESENTATION_COMPLETION_RUN_FENCED'))
    const f = fixture(true)
    await expect(f.write('Details')).rejects.toThrow('PRESENTATION_COMPLETION_RUN_FENCED')
    expect(f.inserted).toEqual([])
    expect(mocks.knowledge).not.toHaveBeenCalled()
  })

  it('keeps a pure knowledge continuation on its original grant and preserves source Details', async () => {
    mocks.presentation.mockResolvedValueOnce(null)
    const f = fixture(true); const result = await f.write('Knowledge result details')
    expect(mocks.commitPresentation).not.toHaveBeenCalled()
    expect(mocks.commitKnowledge).toHaveBeenCalledWith(f.db, expect.objectContaining({
      tenantId: 'tenant', runId: 'wake', messageId: result.id, fence: knowledge,
    }))
    expect(f.inserted[0].message_params).toMatchObject({
      sara_writer_source: 'agent_session_pending_event:knowledge-marker',
      details: 'Knowledge result details\nSource details',
    })
  })

  it('still rejects Details without either exact grant', async () => {
    mocks.presentation.mockResolvedValueOnce(null); mocks.knowledge.mockResolvedValueOnce(null)
    const f = fixture()
    await expect(f.write('Untrusted Details')).rejects.toMatchObject({ code: 'CHAT_RESPONSE_DETAILS_REQUIRE_TURN' })
    expect(f.inserted).toEqual([])
    expect(mocks.commitPresentation).not.toHaveBeenCalled()
  })

  it('still rejects a claimed but no longer authorized pure knowledge continuation', async () => {
    mocks.presentation.mockResolvedValueOnce(null); mocks.knowledge.mockResolvedValueOnce(null)
    const f = fixture(true)
    await expect(f.write()).rejects.toMatchObject({ code: 'KNOWLEDGE_CONTINUATION_FENCED' })
    expect(f.inserted).toEqual([])
  })

  it('fails the message operation if its own receipt cannot commit', async () => {
    mocks.commitPresentation.mockRejectedValueOnce(new Error('receipt commit failed'))
    await expect(fixture().write('Details')).rejects.toThrow('receipt commit failed')
    expect(mocks.commitKnowledge).not.toHaveBeenCalled()
    expect(mocks.arrival).not.toHaveBeenCalled()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('ChatService committed user-message admission signal', () => {
  const userMessage = { role: 'user' as const, content: 'What do you know about me?' }
  const scope = { preloadedThread: { id: 'thread', tenant_id: 'tenant' } }

  it('signals only after COMMIT and before the still-awaited retrieval arrival', async () => {
    const f = fixture(), inserted = deferred<void>(), commit = deferred<void>()
    const arrived = deferred<void>(), arrival = deferred<any>()
    let committed = false, returned = false
    const timings: Record<string, number> = {}
    f.db.transaction = () => ({ execute: async (work: (trx: any) => Promise<any>) => {
      const value = await work(f.db); inserted.resolve(); await commit.promise
      committed = true; return value
    } })
    mocks.arrival.mockImplementationOnce(async () => { arrived.resolve(); return arrival.promise })
    const signal = vi.fn(() => { expect(committed).toBe(true) })
    const pending = withStepTimings(timings, () => new ChatService(f.db).createMessage('thread', 'tenant', userMessage, 'user', {
      ...scope, onCommittedUserMessage: signal,
    })).then(value => { returned = true; return value })
    await inserted.promise
    expect(signal).not.toHaveBeenCalled()
    expect(timings['chat.message_transaction_ms']).toBeUndefined()
    commit.resolve()
    await arrived.promise
    expect(signal).toHaveBeenCalledOnce()
    expect(timings['chat.message_transaction_ms']).toBeGreaterThanOrEqual(0)
    expect(timings['chat.message_transaction_calls']).toBe(1)
    expect(signal).toHaveBeenCalledWith(expect.objectContaining({ id: f.inserted[0].id, role: 'user' }))
    expect(returned).toBe(false)
    arrival.resolve({ outcome: 'queued', preparedJobId: 'arrival' })
    expect((await pending).id).toBe(f.inserted[0].id)
  })

  it('refuses a commit signal inside an enclosing transaction before mutating anything', async () => {
    const f = fixture(), signal = vi.fn()
    f.db.isTransaction = true
    await expect(new ChatService(f.db).createMessage('thread', 'tenant', userMessage, 'user', {
      ...scope, onCommittedUserMessage: signal,
    })).rejects.toThrow('CHAT_ADMISSION_REQUIRES_ROOT_COMMIT')
    expect(f.inserted).toEqual([])
    expect(signal).not.toHaveBeenCalled()
    expect(mocks.arrival).not.toHaveBeenCalled()
  })

  it('does not signal or register arrival when COMMIT rolls back', async () => {
    const f = fixture(), signal = vi.fn()
    f.db.transaction = () => ({ execute: async (work: (trx: any) => Promise<any>) => {
      await work(f.db); throw new Error('COMMIT failed')
    } })
    await expect(new ChatService(f.db).createMessage('thread', 'tenant', userMessage, 'user', {
      ...scope, onCommittedUserMessage: signal,
    })).rejects.toThrow('COMMIT failed')
    expect(signal).not.toHaveBeenCalled()
    expect(mocks.arrival).not.toHaveBeenCalled()
  })

  it('retains the existing logged arrival failure after the commit signal', async () => {
    const f = fixture(), signal = vi.fn(), warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.arrival.mockRejectedValueOnce(new Error('arrival unavailable'))
    try {
      const saved = await new ChatService(f.db).createMessage('thread', 'tenant', userMessage, 'user', {
        ...scope, onCommittedUserMessage: signal,
      })
      expect(saved.id).toBe(f.inserted[0].id)
      expect(signal).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledWith('[ChatService] Retrieval arrival failed after committed chat message',
        expect.objectContaining({ messageId: saved.id, error: 'arrival unavailable' }))
    } finally { warn.mockRestore() }
  })

  it('still awaits original arrival if an unexpected signal observer throws', async () => {
    const f = fixture(), arrived = deferred<void>(), arrival = deferred<any>()
    mocks.arrival.mockImplementationOnce(async () => { arrived.resolve(); return arrival.promise })
    const pending = new ChatService(f.db).createMessage('thread', 'tenant', userMessage, 'user', {
      ...scope, onCommittedUserMessage: () => { throw new Error('signal observer failed') },
    })
    const observed = expect(pending).rejects.toThrow('signal observer failed')
    await arrived.promise
    arrival.resolve({ outcome: 'queued', preparedJobId: 'arrival' })
    await observed
  })

  it('does not signal for assistant messages', async () => {
    const f = fixture(), signal = vi.fn()
    await new ChatService(f.db).createMessage('thread', 'tenant', { role: 'assistant', content: 'Reply' }, 'user', {
      ...scope, onCommittedUserMessage: signal,
    })
    expect(signal).not.toHaveBeenCalled()
    expect(mocks.arrival).toHaveBeenCalledOnce()
  })
})


describe('run origin atomic user-message provenance', () => {
  const scope = { preloadedThread: { id: 'thread', tenant_id: 'tenant' } }
  it.each(['acceptance', 'lane_test'] as const)('commits trusted %s with the initial user message before signalling admission', async chatRunOrigin => {
    const f = fixture()
    const signal = vi.fn(() => expect(f.inserted[0].message_params).toEqual({ origin: chatRunOrigin }))
    await new ChatService(f.db).createMessage('thread', 'tenant', { role: 'user', content: 'Check' }, 'user', {
      ...scope, chatRunOrigin, onCommittedUserMessage: signal,
    })
    expect(signal).toHaveBeenCalledOnce()
    expect(f.inserted).toHaveLength(1)
    expect(f.inserted[0].message_params).toEqual({ origin: chatRunOrigin })
  })

  it.each(['user', 'assistant', 'system'] as const)('does not trust arbitrary %s message metadata', async role => {
    const f = fixture()
    await new ChatService(f.db).createMessage('thread', 'tenant', {
      role, content: 'Check', message_params: { origin: 'acceptance', details: 'Retained details' },
    }, 'user', scope)
    expect(f.inserted[0].message_params).toEqual({ details: 'Retained details' })
  })

  it.each(['assistant', 'system'] as const)('does not apply ingress provenance to a %s message', async role => {
    const f = fixture()
    await new ChatService(f.db).createMessage('thread', 'tenant', { role, content: 'Check' }, 'user', {
      ...scope, chatRunOrigin: 'lane_test',
    })
    expect(f.inserted[0].message_params).toEqual({})
  })
})
