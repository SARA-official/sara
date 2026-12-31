import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: vi.fn(() => ({})),
}))

import { ChatService, type ChatRuntimeTraceEvent } from '../ChatService'

const createdAt = new Date('2026-08-22T20:00:00.000Z')
const fallback = {
  threadId: 'thread-1',
  sessionId: 'session-1',
  runId: 'run-1',
  toolName: 'internal_trace_step',
  stepIndex: 1,
}

function normalize(payload: Record<string, unknown>): ChatRuntimeTraceEvent {
  const service = new ChatService()
  const event = (service as any).normalizeRuntimeTraceEvent(payload, createdAt, fallback)
  expect(event).not.toBeNull()
  return event as ChatRuntimeTraceEvent
}

describe('ChatService runtime trace presentation scope', () => {
  it.each([
    ['missing', undefined],
    ['explicit debug', 'debug'],
    ['legacy-looking primary', 'legacy-primary'],
    ['wrong type', true],
  ])('fails closed for %s scope', (_label, presentationScope) => {
    expect(
      normalize({
        presentation_scope: presentationScope,
        label: 'Primary substantive research completed',
        detail: 'Show this in the primary timeline',
      }).presentation_scope
    ).toBe('debug')
  })

  it('preserves an explicit typed primary scope without inferring it from text or tool name', () => {
    expect(
      normalize({
        presentation_scope: 'primary',
        tool_name: 'internal_trace_step',
        label: 'Mechanical event',
      }).presentation_scope
    ).toBe('primary')
  })

  it('preserves structured source params independently from free status text', () => {
    const event = normalize({
      presentation_scope: 'primary',
      tool_name: 'connected_system_read',
      label: 'Ich suche in sevDesk',
      params: {
        status_message: 'Ich suche in sevDesk',
        source_provider: 'dolibarr',
        source_capability_id: 'dolibarr.invoice.semantic',
        source_capability_version: '1.0.0',
        source_connection_id: 'dolibarr-1',
        source_phase: 'requested',
      },
    })
    expect(event.params).toMatchObject({
      status_message: 'Ich suche in sevDesk',
      source_provider: 'dolibarr',
      source_phase: 'requested',
    })
  })
})
