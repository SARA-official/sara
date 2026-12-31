import { describe, expect, it } from 'vitest'

import { KyselyChatAtomicUnitSourceReader } from './ChatAtomicUnitShadowRuntime'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const TURN_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'

function dbWithTerminalRow(row: Record<string, unknown>) {
  const builder = {
    innerJoin: () => builder,
    leftJoin: () => builder,
    select: () => builder,
    where: () => builder,
    executeTakeFirst: async () => row,
  }
  return { selectFrom: () => builder }
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: TURN_ID,
    tenant_id: TENANT_ID,
    thread_id: THREAD_ID,
    status: 'completed',
    terminal_reason: 'assistant_reply_persisted',
    final_message_id: MESSAGE_ID,
    cancel_requested_at: null,
    completed_at: new Date('2026-07-12T10:00:00.000Z'),
    is_archived: false,
    message_id: MESSAGE_ID,
    agent_session_run_id: RUN_ID,
    ai_context_enabled: true,
    ai_context_toggled_at: null,
    ai_context_toggled_by: null,
    ...overrides,
  }
}

async function read(overrides: Record<string, unknown> = {}) {
  const reader = new KyselyChatAtomicUnitSourceReader(dbWithTerminalRow(row(overrides)) as never)
  return reader.getTerminalArtifactFence({
    tenant_id: TENANT_ID,
    thread_id: THREAD_ID,
    message_id: MESSAGE_ID,
    turn_id: TURN_ID,
    run_id: RUN_ID,
    terminal_artifact_id: TURN_ID,
  })
}

describe('KyselyChatAtomicUnitSourceReader terminal fences', () => {
  it('stamps a successful exactly-once terminal fence from persisted rows', async () => {
    await expect(read()).resolves.toMatchObject({
      state: 'completed',
      exactly_once: true,
      current: true,
      cancellation_version: 0,
      run_id: RUN_ID,
      terminal_artifact_id: TURN_ID,
    })
  })

  it('preserves persisted cancellation so a successful-looking snapshot cannot authorize intake', async () => {
    await expect(
      read({
        status: 'cancelled',
        terminal_reason: 'cancel_requested',
        cancel_requested_at: new Date(),
      })
    ).resolves.toMatchObject({
      state: 'cancelled',
      exactly_once: false,
      cancellation_version: 1,
    })
  })

  it('marks a non-authorizing completed terminal reason as stale', async () => {
    await expect(read({ terminal_reason: 'superseded_result' })).resolves.toMatchObject({
      state: 'stale',
      exactly_once: false,
    })
  })
})
