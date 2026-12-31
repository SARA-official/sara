import { describe, expect, it, vi } from 'vitest'

import { chatPreparationStageForKey, settleChatPreparationStatus, withChatPreparationStatus,
  type ChatPreparationStageFrame } from './chatPreparationStatus'
import { timeStepAwait } from './stepTimings'

const scope = {
  tenantId: '00000000-0000-4000-8000-000000000001', sessionId: '00000000-0000-4000-8000-000000000002',
  threadId: '00000000-0000-4000-8000-000000000003', chatTurnId: '00000000-0000-4000-8000-000000000004',
  sourceMessageId: '00000000-0000-4000-8000-000000000005',
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('chat preparation status', () => {
  it('maps only real preparation phases to a stage', () => {
    expect(chatPreparationStageForKey('context.transcript.messages')).toBe('chat_context_history')
    expect(chatPreparationStageForKey('context.transcript.replay_memory.rules')).toBe('chat_context_memory')
    expect(chatPreparationStageForKey('context.memory.topics')).toBe('chat_context_memory')
    expect(chatPreparationStageForKey('knowledge.atomic.embedding_ms')).toBe('chat_context_knowledge')
    expect(chatPreparationStageForKey('read_source.knowledge.atomic_read')).toBe('chat_context_knowledge')
    expect(chatPreparationStageForKey('turn.gateway.main.http_dispatch_ms')).toBe('chat_model_waiting')
    expect(chatPreparationStageForKey('turn.gateway.utility.http_dispatch_ms')).toBeNull()
    expect(chatPreparationStageForKey('turn.start.create_run_ms')).toBeNull()
  })

  it('reports the run-start preparation phases as the existing sources stage', () => {
    expect(chatPreparationStageForKey('turn.start.model_selection_ms')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('turn.start.runtime_config_ms')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('turn.start.runtime_resolve_ms')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('turn.start.context_ms')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('context.scope.thread')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('context.session.row')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('context.chat_approvals')).toBe('chat_context_sources')
    expect(chatPreparationStageForKey('context.user_package')).toBe('chat_context_sources')
  })

  it('starts with the run-start sources frame before the turn has context', async () => {
    const frames: ChatPreparationStageFrame[] = []
    await withChatPreparationStatus(scope, async frame => { frames.push(frame) }, () => undefined, async () => {
      await timeStepAwait('turn.start.model_selection_ms', async () => undefined)
      await timeStepAwait('context.memory.rules', async () => undefined)
      await settleChatPreparationStatus()
    })
    expect(frames.map(frame => frame.stage)).toEqual(['chat_context_sources', 'chat_context_memory'])
  })

  it('emits the running phase as it starts, re-shows an overlapping one, and stops at the main call', async () => {
    const frames: ChatPreparationStageFrame[] = []
    const write = vi.fn(async (frame: ChatPreparationStageFrame) => { frames.push(frame) })
    await withChatPreparationStatus(scope, write, () => undefined, async () => {
      const memory = deferred()
      const memoryRead = timeStepAwait('context.memory.rules', () => memory.promise)
      // History starts while memory runs, ends first; memory is still running and is shown again.
      await timeStepAwait('context.transcript.messages', async () => undefined)
      // A second memory part while memory is already shown reports nothing new.
      await timeStepAwait('context.memory.preferences', async () => undefined)
      memory.resolve()
      await memoryRead
      await timeStepAwait('knowledge.atomic.embedding_ms', async () => undefined)
      await timeStepAwait('read_source.knowledge.atomic_read', async () => undefined)
      await timeStepAwait('turn.gateway.main.http_dispatch_ms', async () => undefined)
      // After the main call nothing is reported any more: tool frames and the answer own the surface.
      await timeStepAwait('context.transcript.messages', async () => undefined)
      await timeStepAwait('knowledge.atomic.embedding_ms', async () => undefined)
      await settleChatPreparationStatus()
    })
    expect(frames.map(frame => frame.stage)).toEqual([
      'chat_context_memory', 'chat_context_history', 'chat_context_memory',
      'chat_context_knowledge', 'chat_model_waiting',
    ])
    for (const frame of frames) expect(frame).toMatchObject(scope)
    expect(new Set(frames.map(frame => frame.id)).size).toBe(frames.length)
    const times = frames.map(frame => Date.parse(frame.createdAt))
    expect([...times].sort((a, b) => a - b)).toEqual(times)
  })

  it('reports nothing without a complete turn scope or outside a chat turn', async () => {
    const write = vi.fn(async () => undefined)
    await withChatPreparationStatus({ ...scope, sessionId: undefined }, write, () => undefined, async () => {
      await timeStepAwait('context.memory.rules', async () => undefined)
    })
    await timeStepAwait('context.memory.rules', async () => undefined)
    expect(write).not.toHaveBeenCalled()
  })

  it('never lets a failed status write fail or delay the phase', async () => {
    const failures: unknown[] = []
    const gate = deferred()
    const write = vi.fn(async () => { await gate.promise; throw new Error('insert refused') })
    const value = await withChatPreparationStatus(scope, write, error => { failures.push(error) },
      () => timeStepAwait('context.memory.rules', async () => 'memory read'))
    expect(value).toBe('memory read')
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(failures).toHaveLength(1)
  })
})
