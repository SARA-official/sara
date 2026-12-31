import { describe, expect, it, vi } from 'vitest'
import { canonicalAgentChatAdapter, getCanonicalAgentSourceAdapter } from './index'
import { projectProactiveRuntimeInstructions } from '../../../services/ProactivePolicy'
import { buildSessionWakeCauseTranscript, type SessionWakeCause } from '../runtime/SessionWakeInbox'

describe('source-owned runtime instruction projection', () => {
  it('offers no projector or database reads for ordinary Chat or Task', () => {
    const context = { proactive_snapshot: undefined } as Parameters<NonNullable<typeof canonicalAgentChatAdapter.getRuntimeInstructionProjector>>[0]
    expect(canonicalAgentChatAdapter.getRuntimeInstructionProjector?.(context)).toBeUndefined()
    expect(getCanonicalAgentSourceAdapter('task').getRuntimeInstructionProjector).toBeUndefined()
    expect(canonicalAgentChatAdapter.getRuntimeInstructionProjector?.({ ...context, proactive_snapshot: {} as never }))
      .toBe(projectProactiveRuntimeInstructions)
  })

  it('does not query any source without entries and retains ordinary Chat entries without a binding', async () => {
    const selectFrom = vi.fn(() => query)
    const query: any = new Proxy({}, { get: (_, key) => key === 'executeTakeFirst'
      ? async () => undefined : () => query })
    const db = { selectFrom } as any
    const input = { tenantId: 'tenant', sessionId: 'session', sourceEntityId: 'thread', requestedByUserId: 'owner',
      phase: 'revalidate' as const, entries: [] }
    expect(await projectProactiveRuntimeInstructions(input, db)).toEqual(new Map())
    expect(selectFrom).not.toHaveBeenCalled()
    expect(await projectProactiveRuntimeInstructions({ ...input, entries: [{ sourceIdentity: 'chat_message:message', content: 'unchanged' }] }, db))
      .toEqual(new Map())
    expect(selectFrom.mock.calls).toEqual([['user_settings']])
  })

  it('deduplicates freshly projected instructions only with matching bytes and source provenance, preserving frozen cause text', () => {
    const cause: SessionWakeCause = { causeId: 'cause', eventType: 'proactive.wakeup', sourceRunId: null,
      reason: 'proactive.manual', availableAt: new Date(), createdAt: new Date(), payload: {
        proactive_format_version: 2, proactive_instruction_text: 'frozen original', message_id: 'carrier',
      } }
    const before = JSON.stringify(cause)
    const projection = new Map([['session_wake_cause:cause', 'fresh unavailable projection']])
    const represented = { message: { role: 'system', content: 'fresh unavailable projection' }, source: {
      provenance: 'runtime_instruction', source_identity: 'chat_message:carrier', source_origin: 'persisted_chat_message',
    } }
    expect(buildSessionWakeCauseTranscript([cause], [represented], projection)).toEqual([])
    for (const changed of [ { ...represented, message: { ...represented.message, content: 'different' } },
      { ...represented, source: { ...represented.source, provenance: 'user_input' } },
      { ...represented, source: { ...represented.source, source_identity: 'chat_message:other' } } ]) {
      expect(buildSessionWakeCauseTranscript([cause], [changed], projection)[0]?.message.content).toBe('fresh unavailable projection')
    }
    expect(buildSessionWakeCauseTranscript([cause])[0]?.message.content).toBe('frozen original')
    expect(JSON.stringify(cause)).toBe(before)
  })
})
