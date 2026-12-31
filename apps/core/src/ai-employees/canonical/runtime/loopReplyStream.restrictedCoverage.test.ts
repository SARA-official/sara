import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMainReplyStream } from './loopReplyStream'

const restrictedKnowledgeRead = {
  tool: 'workspace_read',
  source: { domain: 'knowledge', trace_id: 'trace', broker_run_id: 'broker' },
  request: { domain: 'knowledge', category: 'dev', question: 'Harness', read_mode: 'search',
    status_message: 'Suche im Entwicklungswissen nach Harness', answer_contract: 'list' },
  coverage: { scope: 'requested_window', status: 'partial', has_more: true, completeness: 'bounded',
    returned_count: 5, negative_claims_allowed: false },
  identity: 'knowledge-read-identity',
  answerability: null,
  read_adapter_meta: {
    coverage: { status: 'partial', has_more: true, predicate_exhausted: false,
      complete_for_request: false, negative_claims_allowed: false },
  },
}

function streamContext(state: Record<string, unknown>) {
  return {
    replyStreamBinding: { threadId: 'thread', turnId: 'turn', userMessageId: 'message', userId: 'user' },
    sourceRuntime: { sourceType: 'chat' },
    context: { streaming: true },
    state: { run: { id: 'run' } },
    currentReadState: () => state,
    chatFixedTools: [],
    filterReplyStreamText: (text: string) => text,
    streamScope: () => ({}),
    throwIfStopped: async () => {},
    restoreOpenReads: async () => {},
    buildExecutorRuntime: () => ({}),
  } as Parameters<typeof createMainReplyStream>[0]
}

describe('main reply stream with restricted source coverage', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('starts streaming when a partial knowledge read only withholds absence claims', () => {
    vi.stubEnv('CHAT_CLAIM_JUDGE', '1')
    const state = { anchor: { turn_id: 'turn', source_message_id: 'message' },
      coverage_reads: [restrictedKnowledgeRead] }
    const stream = createMainReplyStream(streamContext(state))
    expect(stream).not.toBeNull()
  })

  it('still starts streaming without restricted coverage and respects the streaming preference', () => {
    vi.stubEnv('CHAT_CLAIM_JUDGE', '1')
    const state = { anchor: { turn_id: 'turn', source_message_id: 'message' }, coverage_reads: [] }
    expect(createMainReplyStream(streamContext(state))).not.toBeNull()
    const disabled = streamContext(state)
    disabled.context.streaming = false
    expect(createMainReplyStream(disabled)).toBeNull()
  })
})
