import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openChatRun } from './index'

const ports = vi.hoisted(() => ({
  started: vi.fn(), writer: vi.fn(), begin: vi.fn(), settle: vi.fn(), exact: vi.fn(),
  finishProgress: vi.fn(), terminal: vi.fn(), close: vi.fn(),
  turn: vi.fn(), receipt: vi.fn(), finalizeFailure: vi.fn(),
}))
vi.mock('./admission', () => ({ admitChat: async () => ({
  db: {}, sessionId: 'session', runId: 'run', tenantId: 'tenant', threadId: 'thread', turnId: 'turn',
  input: {}, run: {}, userMessageId: 'question', userId: 'user',
}) }))
vi.mock('./lease', () => ({ watchLease: () => ({
  close: ports.close, assertActive: vi.fn(), signal: new AbortController().signal,
}) }))
vi.mock('../../../db/repositories/agentSession', () => ({
  countLoopSessionRuns: async () => ({ count: 1 }), getFinalizedAgentChatReceipt: ports.receipt,
}))
vi.mock('../../../services/chat/ChatTurnLifecycleService', () => ({ chatTurnLifecycleService: { get: ports.turn } }))
vi.mock('../../../services/AiEmployeeChatRunRecoveryService', () => ({
  isChatContextCapacityFailure: () => false,
  AiEmployeeChatRunRecoveryService: class { finalizeChatRun = ports.finalizeFailure },
}))
vi.mock('../runtime/loopLifecycle', () => ({
  trackChatRunProgress: () => vi.fn(), finishChatProgress: ports.finishProgress,
  assertChatRunCommitLease: vi.fn(), CanonicalAgentRuntimeDeadlineError: class extends Error {},
  CanonicalAgentUserCancelledError: class extends Error {},
}))
vi.mock('../runtime/runTerminalGuards', () => ({ describeRunFailure: vi.fn() }))
vi.mock('../runtime/RunLeaseService', () => ({ RunLeaseLostError: class extends Error {} }))
vi.mock('../runtime/emitRuntimeEvent', () => ({
  runtimeEventDedupId: vi.fn(),
  emitRuntimeEvents: async ([draft]: { type: string }[]) => {
    if (draft?.type === 'run.started') await ports.started()
    if (draft && draft.type !== 'run.started') await ports.terminal(draft.type.slice('run.'.length))
  },
}))
vi.mock('../runtime/stepRecovery', () => ({
  beginStepRecord: ports.begin, settleStepRecord: ports.settle, hasExactAuthoritySettledStep: ports.exact,
}))
vi.mock('../tools/executor', () => ({ executeCanonicalAgentTool: ports.writer }))
vi.mock('../promptContext', () => ({}))
vi.mock('../../../services/chat/chatSemanticMessages', () => ({}))
vi.mock('../../../services/lagebild/semantics', () => ({}))
vi.mock('../../../services/retrieval/ChatReadGatewayService', () => ({}))
vi.mock('../runtime/chatSourceAttachment', () => ({}))
vi.mock('../runtime/loopPromptCompaction', () => ({ createCanonicalAgentToolReferenceStore: () => ({ currentTurnWorkspaceSources: [] }) }))
vi.mock('../runtime/tool-execution/payloadEnrichment', () => ({ enrichChatMessageCreatePayload: ({ payload }: any) => payload }))
vi.mock('../tools/executor/chatTools', () => ({}))
vi.mock('../tools/schemas', () => ({ chatMessageCreateExecutionSchema: { parse: vi.fn() } }))

const success = { status: 'success', runtime_wait: { stepSettled: true, stepId: 'step' },
  message: { id: 'reply', content: 'Delivered' }, action_log_id: 'action' }

async function deliver() {
  const active = await openChatRun({} as never)
  try {
    const first = active.complete('Delivered', { stepIndex: 11, toolCallId: 'call' })
    expect(active.complete('Second answer')).toBe(first)
    return await first.catch(active.fail)
  } finally { active.close() }
}

describe('one final chat action, including a lost writer acknowledgement', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    ports.begin.mockResolvedValue('step')
    ports.writer.mockResolvedValue(JSON.stringify(success))
    ports.turn.mockResolvedValue({ agent_session_id: 'session', status: 'running', active_run_id: 'run' })
    ports.finalizeFailure.mockResolvedValue(true)
  })

  it('allows request preparation while run.started persists but fences send and failure on that write', async () => {
    let reject!: (e: Error) => void
    ports.started.mockReturnValue(new Promise<void>((_, fail) => { reject = fail }))
    const active = await openChatRun({} as never)
    const send = vi.fn()
    const checked = active.assertActive().then(send)
    const failed = active.fail(new Error('attachment'))
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()
    expect(ports.turn).not.toHaveBeenCalled()
    reject(new Error('start write failed'))
    await expect(checked).rejects.toThrow('start write failed')
    await expect(failed).rejects.toThrow('start write failed')
    expect(ports.finalizeFailure).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    active.close()
  })

  it('does not store a provisional answer before the run.started commit', async () => {
    let release!: () => void
    ports.started.mockReturnValue(new Promise<void>(resolve => { release = resolve }))
    const active = await openChatRun({} as never)
    const saving = active.save('Draft', { toolCallId: 'one' })
    await Promise.resolve()
    expect(ports.begin).not.toHaveBeenCalled()
    release()
    await saving
    expect(ports.begin).toHaveBeenCalledOnce()
    active.close()
  })

  it('takes no recovery reads on a valid acknowledgement', async () => {
    expect(await deliver()).toMatchObject({ status: 'completed', resultText: 'Delivered', actionLogId: 'action' })
    expect(ports.writer).toHaveBeenCalledOnce()
    expect(ports.turn).not.toHaveBeenCalled()
    expect(ports.exact).not.toHaveBeenCalled()
    expect(ports.finishProgress).toHaveBeenCalledOnce()
    expect(ports.terminal).toHaveBeenCalledWith('completed')
  })

  it('gives the shown thinking to the writer beside the payload, never in a step or in the reply itself', async () => {
    const active = await openChatRun({} as never)
    await active.complete('Delivered', { toolCallId: 'call', thinking: 'Shown thinking' })
    active.close()
    const [command] = ports.writer.mock.calls[0]!
    expect(command.runtime.replyThinking).toBe('Shown thinking')
    expect(JSON.stringify(command.payload)).not.toContain('Shown thinking')
    const { db: _db, ...step } = ports.begin.mock.calls[0]![0]
    expect(JSON.stringify(step)).not.toContain('Shown thinking')
  })

  it('stores the finished text before the first check and closes the step when that check fails', async () => {
    const order: string[] = []
    ports.begin.mockImplementation(async () => { order.push('stored'); return 'step' })
    const evidence = { sourceRefs: ['atomic_unit:a'], wikiReads: [], noteBodies: [], dealReceipts: [] }
    const active = await openChatRun({} as never)
    const beforeCommit = async () => { order.push('checked'); throw new Error('SDK_PROOF_PIN_MISSING: workspace_read') }
    await expect(active.complete('Finished answer', { toolCallId: 'call', beforeCommit, evidence }))
      .rejects.toThrow('SDK_PROOF_PIN_MISSING')
    expect(order).toEqual(['stored', 'checked'])
    expect(ports.begin.mock.calls[0]![0]).toMatchObject({ inputJson: { content: 'Finished answer' },
      normalizedInputJson: { content: 'Finished answer' },
      checkpointJson: { chat_final_draft: { quality: 'pending', read_evidence: evidence } } })
    expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ stepId: 'step', resultStatus: 'error',
      errorJson: { code: 'SDK_PROOF_PIN_MISSING' } }))
    expect(ports.writer).not.toHaveBeenCalled()
    active.close()
  })

  it('keeps an answer beside running calls, then delivers it from the same step or drops it', async () => {
    const active = await openChatRun({} as never)
    await active.save('First', { toolCallId: 'one' })
    await active.discard()
    expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'one', errorJson: { code: 'CHAT_REPLY_PENDING' } }))
    await active.save('Second', { toolCallId: 'two', stepIndex: 5 })
    expect(await active.complete('Second', { toolCallId: 'two', stepIndex: 5 })).toMatchObject({ status: 'completed' })
    expect(ports.begin).toHaveBeenCalledTimes(2)
    expect(ports.writer).toHaveBeenCalledOnce()
    active.close()
  })

  it.each(['throw', 'malformed', 'wrong step'])('closes the open step on %s and never writes a second answer', async failure => {
    if (failure === 'throw') ports.writer.mockRejectedValue(new Error('writer unavailable'))
    else ports.writer.mockResolvedValue(failure === 'malformed' ? '{' :
      JSON.stringify({ ...success, runtime_wait: { stepId: 'other', stepSettled: true } }))
    expect(await deliver()).toMatchObject({ status: 'failed' })
    expect(ports.writer).toHaveBeenCalledOnce()
    expect(ports.settle).toHaveBeenCalledOnce()
    expect(ports.settle).toHaveBeenCalledWith(expect.objectContaining({
      stepId: 'step', stepIndex: 11, toolCallId: 'call', resultStatus: 'error',
    }))
    expect(ports.finalizeFailure).toHaveBeenCalledOnce()
    expect(ports.terminal).toHaveBeenCalledWith('failed')
  })

  it.each([false, true])('surfaces an exhausted terminal event retry without rewriting the reply, lost ACK %s', async lost => {
    if (lost) {
      ports.writer.mockRejectedValue(new Error('lost ACK'))
      ports.exact.mockResolvedValue(true)
    }
    ports.terminal.mockRejectedValue(new Error('event transport unavailable'))
    await expect(deliver()).rejects.toMatchObject({
      name: 'CommittedTerminalRuntimeEventPersistenceError', terminalStatus: 'completed',
    })
    expect(ports.terminal.mock.calls).toEqual([['completed'], ['completed']])
    expect(ports.writer).toHaveBeenCalledOnce()
    expect(ports.settle).not.toHaveBeenCalled()
    expect(ports.finalizeFailure).not.toHaveBeenCalled()
  })

  it('does not re-settle a committed step if the writer threw after commit', async () => {
    ports.writer.mockRejectedValue(new Error('lost receipt'))
    ports.exact.mockResolvedValue(true)
    expect(await deliver()).toMatchObject({ status: 'completed' })
    expect(ports.exact).toHaveBeenCalledWith(expect.objectContaining({ stepId: 'step', runId: 'run', toolCallId: 'call' }))
    expect(ports.writer).toHaveBeenCalledOnce()
    expect(ports.settle).not.toHaveBeenCalled()
    expect(ports.finalizeFailure).not.toHaveBeenCalled()
    expect(ports.finishProgress).toHaveBeenCalledOnce()
    expect(ports.finishProgress).toHaveBeenCalledWith(expect.objectContaining({ stepIndex: 11, runId: 'run' }))
    expect(ports.terminal).toHaveBeenCalledOnce()
    expect(ports.terminal).toHaveBeenCalledWith('completed')
  })

  it.each([true, false])('attributes a concurrent terminal row to the exact run only, own reply %s', async own => {
    ports.writer.mockRejectedValue(new Error('late writer'))
    ports.settle.mockRejectedValue(new Error('already settled'))
    ports.turn.mockResolvedValue({ status: 'completed', final_message_id: 'reply', agent_session_id: 'session' })
    ports.receipt.mockResolvedValue(own ? { id: 'turn' } : undefined)
    expect(await deliver()).toMatchObject({ status: own ? 'completed' : 'failed' })
    expect(ports.receipt).toHaveBeenCalledWith({ tenantId: 'tenant' }, 'session', 'run', 'reply')
    expect(ports.writer).toHaveBeenCalledOnce()
    expect(ports.finalizeFailure).not.toHaveBeenCalled()
    expect(ports.finishProgress).toHaveBeenCalledTimes(own ? 1 : 0)
    expect(ports.terminal).toHaveBeenCalledTimes(own ? 1 : 0)
    if (own) {
      expect(ports.terminal).toHaveBeenCalledWith('completed')
      expect(ports.finishProgress).toHaveBeenCalledWith(expect.objectContaining({ stepIndex: 11 }))
    }
  })
})
