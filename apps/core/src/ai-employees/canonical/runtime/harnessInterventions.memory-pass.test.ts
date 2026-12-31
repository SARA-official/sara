import { describe, expect, it, vi } from 'vitest'
vi.mock('./emitRuntimeEvent', () => ({ runtimeEventDedupId: (...args: string[]) => args.join(':'), persistRuntimeEventInTransaction: vi.fn() }))
import { createMemoryPassOutcomeIntervention } from './harnessInterventions'

function database() {
  const row = { chat_turn_id: 'turn', source_entity_type: 'chat_thread', source_entity_id: 'thread' }
  const q: any = { innerJoin: () => q, select: () => q, where: () => q, executeTakeFirst: async () => row }
  return { selectFrom: () => q } as any
}
const input = { tenantId: 'tenant', sessionId: 'session', runId: 'run', preparedJobId: 'job',
  status: 'failed' as const, reason: 'execution_failed' as const, occurredAt: new Date('2026-11-08T07:00:00Z') }
describe('memory-pass outcome diagnostics', () => {
  it('retains the safe permanent cause on the existing intervention event', async () => {
    const event = await createMemoryPassOutcomeIntervention(database(), { ...input, causeCode: 'SOURCE_CONTEXT_MISMATCH' })
    expect(event.payload_json).toMatchObject({ kind: 'memory_pass_failed', cause_code: 'SOURCE_CONTEXT_MISMATCH' })
  })
  it('does not copy arbitrary error text into the event', async () => {
    const event = await createMemoryPassOutcomeIntervention(database(), { ...input, causeCode: 'private source text' })
    expect(event.payload_json).toMatchObject({ cause_code: null })
    expect(JSON.stringify(event)).not.toContain('private source text')
  })
})
