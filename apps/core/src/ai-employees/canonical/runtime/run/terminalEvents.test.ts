import { describe, expect, it, vi } from 'vitest'

import { createRunTerminalEventEmitter } from './terminalEvents'

vi.mock('../emitRuntimeEvent', () => ({
  runtimeEventDedupId: (...parts: string[]) => parts.join(':'),
}))

describe('run terminal failure error codes', () => {
  it('persists a safe underlying error code without exposing its message', async () => {
    const writeTerminalRuntimeEvents = vi.fn(async () => {})
    const emitter = createRunTerminalEventEmitter({
      readSessionStatus: async () => 'active',
      writeTerminalRuntimeEvents,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      runId: 'run-1',
      sourceType: 'chat',
    })

    await emitter.emitRunTerminal('failed', 'AI_BUDGET_EXCEEDED')

    expect(writeTerminalRuntimeEvents).toHaveBeenCalledOnce()
    expect(writeTerminalRuntimeEvents.mock.calls[0]?.[0][0]).toMatchObject({
      type: 'run.failed',
      payload_json: {
        status_key: 'failed',
        state: 'failed',
        error_code: 'AI_BUDGET_EXCEEDED',
      },
    })
    expect(JSON.stringify(writeTerminalRuntimeEvents.mock.calls[0]?.[0])).not.toMatch(
      /provider message|secret/i
    )
  })

  it('falls back to the generic code for unsafe error text', async () => {
    const writeTerminalRuntimeEvents = vi.fn(async () => {})
    const emitter = createRunTerminalEventEmitter({
      readSessionStatus: async () => 'active',
      writeTerminalRuntimeEvents,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      runId: 'run-2',
      sourceType: 'chat',
    })

    await emitter.emitRunTerminal('failed', 'provider message contains secret')

    expect(writeTerminalRuntimeEvents.mock.calls[0]?.[0][0]).toMatchObject({
      type: 'run.failed',
      payload_json: { error_code: 'AGENT_RUN_FAILED' },
    })
  })
})
