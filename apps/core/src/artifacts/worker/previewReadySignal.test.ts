import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'

const emitChatWorkingStateEvent = vi.fn(async () => undefined)
vi.mock('../../ai-employees/canonical/runtime/loopLifecycle', () => ({ emitChatWorkingStateEvent }))

import { emitDocumentPreviewReady, type PreviewReadyScope } from './previewReadySignal'

const SCOPE: PreviewReadyScope = {
  tenant_id: 't1',
  operation_id: 'op1',
  revision_id: 'rev1',
  artifact_public_id: 'art_doc',
  causative_session_id: 's1',
  causative_run_id: 'r1',
  causative_step_id: 'st1',
}

function fakeDb(rows: Record<string, unknown>): Kysely<Database> {
  const builder = (table: string): Record<string, unknown> => {
    const query: Record<string, unknown> = {}
    for (const method of ['select', 'where']) query[method] = () => query
    query.executeTakeFirst = async () => rows[table]
    return query
  }
  return { selectFrom: (table: string) => builder(table) } as unknown as Kysely<Database>
}

const FULL = {
  agent_session_step: { step_index: 4, tool_key: 'artifact_create' },
  agent_session: { source_entity_type: 'chat_thread', source_entity_id: 'th1' },
  chat_turn: { id: 'tu1', user_message_id: 'um1' },
}

describe('emitDocumentPreviewReady', () => {
  it('writes one non-terminal chat.progress from persisted causative scope only', async () => {
    emitChatWorkingStateEvent.mockClear()
    expect(await emitDocumentPreviewReady(fakeDb(FULL), SCOPE)).toBe(true)
    expect(emitChatWorkingStateEvent).toHaveBeenCalledTimes(1)
    const call = (emitChatWorkingStateEvent.mock.calls[0] as unknown as [Record<string, unknown>])[0]
    expect(call).toMatchObject({
      tenantId: 't1', sessionId: 's1', runId: 'r1', threadId: 'th1', chatTurnId: 'tu1',
      sourceMessageId: 'um1', stepIndex: 4, toolName: 'artifact_create',
      phase: 'started', status: 'running', label: 'Vorschau bereit.', progressKey: 'artifact.preview_ready',
    })
    expect(JSON.parse(call.detail as string)).toEqual({
      schema: 'sara.artifact-preview-ready.v1', artifact_ref: 'art_doc', revision_ref: 'rev1',
      operation_ref: 'op1', output_role: 'slide-page-001', output_state: 'ready',
    })
  })

  it.each([
    ['no session', { causative_session_id: null }, FULL],
    ['no run', { causative_run_id: null }, FULL],
    ['no step', { causative_step_id: null }, FULL],
    ['step row gone', {}, { ...FULL, agent_session_step: undefined }],
    ['not a chat thread', {}, { ...FULL, agent_session: { source_entity_type: 'task', source_entity_id: 'x' } }],
    ['no active turn', {}, { ...FULL, chat_turn: undefined }],
  ])('skips silently: %s', async (_name, override, rows) => {
    emitChatWorkingStateEvent.mockClear()
    expect(await emitDocumentPreviewReady(fakeDb(rows), { ...SCOPE, ...override })).toBe(false)
    expect(emitChatWorkingStateEvent).not.toHaveBeenCalled()
  })
})
