import { expect, it, vi } from 'vitest'
import { liveRead } from './liveRead'
import { subscribeChatPhaseRealtimeEvents, type ChatPhaseRealtimeEvent } from './ChatPhaseRealtimeService'

vi.mock('../../config/database', () => ({ getDatabase: () => { throw new Error('offline') } }))

const scope = { tenantId: 'tenant', threadId: 'thread', sessionId: 'session', chatTurnId: 'turn',
  sourceMessageId: 'message', userId: 'actor' }
function input(domain: string) {
  return { tenantId: scope.tenantId, userId: scope.userId, toolName: 'workspace_read',
    runtime: { ...scope, chatThreadId: scope.threadId, runId: 'run', readSurface: 'chat' },
    payload: { domain, query: 'private', status_message: 'private', participants: [{ name: 'private' }] } } as never
}

it('keeps concurrent reads distinct across disconnect, stop and late resolution, only for the actor', async () => {
  const events: ChatPhaseRealtimeEvent[] = []
  const other = vi.fn()
  const leave = subscribeChatPhaseRealtimeEvents({ ...scope, userId: 'other' }, other)
  const disconnect = subscribeChatPhaseRealtimeEvents(scope, event => events.push(event))
  const controller = new AbortController()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const raw = '  {"result":"private"}\n'
  const note = input('note')
  const before = JSON.stringify(note)
  const a = liveRead(note, controller.signal, async () => { await gate; return raw })
  const b = liveRead(input('task'), new AbortController().signal, async () => { await gate; return raw })
  expect(events.map(e => e.phase)).toEqual(['started', 'started'])
  expect(events.map(e => e.read?.key)).toEqual(['chat.workspaceRead.note.list', 'chat.workspaceRead.task.list'])
  expect(new Set(events.map(e => e.read?.number)).size).toBe(2)
  disconnect()
  const replay: ChatPhaseRealtimeEvent[] = []
  const close = subscribeChatPhaseRealtimeEvents(scope, event => replay.push(event))
  expect(replay).toEqual(events)
  controller.abort()
  expect(replay[2]).toMatchObject({ phase: 'errored', read: events[0]!.read })
  const remaining = vi.fn()
  const finish = subscribeChatPhaseRealtimeEvents(scope, remaining)
  expect(remaining.mock.calls).toEqual([[events[1]]])
  release()
  expect(await Promise.all([a, b])).toEqual([raw, raw])
  expect(JSON.stringify(note)).toBe(before)
  expect(replay.map(e => e.phase)).toEqual(['started', 'started', 'errored', 'completed'])
  expect(replay[3]!.read).toEqual(events[1]!.read)
  expect(JSON.stringify(replay)).not.toContain('private')
  expect(other).not.toHaveBeenCalled()
  close(); leave(); finish()
  const after = vi.fn()
  subscribeChatPhaseRealtimeEvents(scope, after)()
  expect(after).not.toHaveBeenCalled()
})

it('closes a rejected read without changing the exception or replaying it', async () => {
  const error = new Error('private')
  await expect(liveRead(input('task'), new AbortController().signal, async () => { throw error })).rejects.toBe(error)
  const listener = vi.fn()
  subscribeChatPhaseRealtimeEvents(scope, listener)()
  expect(listener).not.toHaveBeenCalled()
})
