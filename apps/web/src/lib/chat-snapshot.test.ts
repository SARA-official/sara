import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from './chat-queries'
import {
  activateChatSnapshot,
  clearChatSnapshot,
  getChatSnapshotGeneration,
  loadChatSnapshot,
  saveChatSnapshot,
  type ChatSnapshotScope,
} from './chat-snapshot'

const scope: ChatSnapshotScope = { tenantId: 'tenant-a', userId: 'user-a', threadId: 'thread-a' }
const older = '2026-11-05T10:00:00Z'
const newer = '2026-11-05T10:01:00Z'
const row = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'message-a', thread_id: 'thread-a', role: 'assistant', content: 'TEST complete text',
  created_at: older, reasoning_content: null, used_snippets: null, sources: null, ...overrides,
})
const save = (messages = [row()], updatedAt = newer, target = scope, isComplete = true) =>
  saveChatSnapshot(target, { messages, updatedAt, isComplete, generation: getChatSnapshotGeneration() })
const text = () => Array.from({ length: sessionStorage.length }, (_, index) =>
  sessionStorage.getItem(sessionStorage.key(index)!)).join('')

beforeEach(() => { sessionStorage.clear(); clearChatSnapshot() })
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); sessionStorage.clear() })

describe('5.61 last conversation snapshot selection', () => {
  it.each(Array.from({ length: 20 }, (_, index) => index))('rejects incomplete state %i without storing partial rows', index => {
    const running = index % 4
    const messages = [row({ id: `complete-${index}` }), row({
      id: running === 0 ? `pending-${index}` : `message-${index}`,
      ...(running === 1 ? { runtime_trace: { status: 'running', currentLabel: null, currentToolName: null, currentPhase: null, log: [] } } : {}),
      ...(running === 2 ? { attachments: [{ id: 'attachment', type: 'asset', ref_id: 'asset', created_at: older }] } : {}),
    })]
    const result = save(messages, newer, scope, running !== 3)
    if (running === 2) {
      expect(result).toBe(true)
      expect(loadChatSnapshot(scope)?.messages.map(message => message.id)).toEqual([`complete-${index}`])
      expect(text()).not.toContain('attachment')
    } else {
      expect(result).toBe(false)
      expect(sessionStorage.length).toBe(0)
    }
    expect(text()).not.toContain('pending-')
    expect(text()).not.toContain('runtime_trace')
  })

  it('stores only plain finished fields, preserving text without a size cap', () => {
    const content = 'TEST '.repeat(25_000)
    expect(save([row({ content, reasoning_content: 'private reasoning', sources: [{ text: 'private source' }],
      used_snippets: [{ text: 'private snippet' }], agent_session_run_id: 'private run',
      runtime_trace: { status: 'complete', currentLabel: null, currentToolName: null, currentPhase: null, log: [] },
    })])).toBe(true)
    expect(loadChatSnapshot(scope)?.messages[0]).toEqual(row({ content }))
    expect(text()).not.toMatch(/private|reasoning_content|sources|used_snippets|agent_session|runtime_trace/)
  })

  it('preserves semantic and AI-context markers so a non-plain row does not become an ordinary reply', () => {
    const semantic = row({ semantic_type: 'knowledge_receipt', ai_context_enabled: false })
    expect(save([semantic])).toBe(true)
    expect(loadChatSnapshot(scope)?.messages).toEqual([semantic])
  })

  it('retains exactly the last opened conversation, even if its server timestamp is older', () => {
    expect(save()).toBe(true)
    const next = { ...scope, threadId: 'thread-b' }
    expect(save([row({ thread_id: 'thread-b' })], older, next)).toBe(true)
    expect(sessionStorage.length).toBe(1)
    expect(loadChatSnapshot(scope)).toBeNull()
    expect(loadChatSnapshot(next)?.updatedAt).toBe(older)
  })

  it('replaces an equal-version server result exactly, including deletions and edits', () => {
    save([row(), row({ id: 'message-b', content: 'remove me' })])
    expect(save([row({ content: 'edited' })])).toBe(true)
    expect(loadChatSnapshot(scope)?.messages).toEqual([row({ content: 'edited' })])
    expect(text()).not.toContain('remove me')
    expect(save([])).toBe(true)
    expect(loadChatSnapshot(scope)?.messages).toEqual([])
  })

  it.each(Array.from({ length: 10 }, (_, index) => index))('older completion %i cannot replace the newer version', () => {
    save([row({ content: 'newer' })], newer)
    expect(save([row({ content: 'older' })], older)).toBe(false)
    expect(loadChatSnapshot(scope)?.messages[0].content).toBe('newer')
  })
})

describe('5.61 scope and lifecycle', () => {
  it.each(['tenantId', 'userId', 'threadId'] as const)('loads no text under another %s', field => {
    save()
    expect(loadChatSnapshot({ ...scope, [field]: 'other' })).toBeNull()
  })

  it.each(['logout', 'user change', 'workspace change'])('%s removes text and rejects old asynchronous completion', () => {
    save()
    sessionStorage.setItem('sara.chat-snapshot:v0:legacy', 'TEST old schema text')
    sessionStorage.setItem('unrelated', 'keep')
    const generation = getChatSnapshotGeneration()
    clearChatSnapshot()
    expect(text()).not.toContain('TEST')
    expect(loadChatSnapshot(scope)).toBeNull()
    expect(saveChatSnapshot(scope, { messages: [row()], updatedAt: newer, isComplete: true, generation })).toBe(false)
    expect(sessionStorage.getItem('unrelated')).toBe('keep')
  })

  it('isolates separate tab session stores: older tab cannot overwrite the first tab', () => {
    const firstTab = window.sessionStorage
    const values = new Map<string, string>()
    const secondTab: Storage = {
      get length() { return values.size },
      key: index => [...values.keys()][index] ?? null,
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value) },
      removeItem: key => { values.delete(key) },
      clear: () => { values.clear() },
    }
    save([row({ content: 'first tab newer' })], newer)
    vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(secondTab)
    for (let index = 0; index < 10; index += 1) save([row({ content: 'second tab older' })], older)
    expect(loadChatSnapshot(scope)?.messages[0].content).toBe('second tab older')
    vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(firstTab)
    expect(loadChatSnapshot(scope)?.messages[0].content).toBe('first tab newer')
  })

  it('feature off prevents loading/saving but still clears existing text', () => {
    save()
    vi.stubEnv('NEXT_PUBLIC_CHAT_SNAPSHOT', '0')
    expect(loadChatSnapshot(scope)).toBeNull()
    expect(save()).toBe(false)
    clearChatSnapshot()
    expect(text()).not.toContain('TEST')
  })

  it('does not trust malformed stored rows or unexpected metadata', () => {
    save()
    const key = sessionStorage.key(0)!
    const value = JSON.parse(sessionStorage.getItem(key)!)
    value.messages[0].sources = [{ text: 'foreign source' }]
    sessionStorage.setItem(key, JSON.stringify(value))
    expect(loadChatSnapshot(scope)).toBeNull()
    sessionStorage.setItem(key, '{bad json')
    expect(loadChatSnapshot(scope)).toBeNull()
    expect(save()).toBe(true)
    expect(loadChatSnapshot(scope)?.messages).toEqual([row()])
  })

  it('rejects invalid scope, foreign rows and malformed timestamps', () => {
    expect(save([row({ thread_id: 'foreign-thread' })])).toBe(false)
    expect(save([row()], 'invalid')).toBe(false)
    expect(save([row()], newer, { ...scope, userId: '' })).toBe(false)
    expect(save([row({ created_at: 'invalid' })])).toBe(false)
    expect(sessionStorage.length).toBe(0)
  })

  it('unavailable or full sessionStorage does not break the screen or logout', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(save()).toBe(false)
    setItem.mockRestore()
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('blocked') })
    expect(loadChatSnapshot(scope)).toBeNull()
    expect(save()).toBe(false)
    expect(() => clearChatSnapshot()).not.toThrow()
  })
})

it('only the last opened mounted conversation can save; closing it restores the previous pane', () => {
 const first = activateChatSnapshot(scope)
 const other = {...scope, threadId:'thread-b'}
 const second = activateChatSnapshot(other)
 expect(save()).toBe(false)
 expect(save([row({thread_id:'thread-b'})], newer, other)).toBe(true)
 second()
 expect(save()).toBe(true)
 first()
})

it('does not present a terminal partial-error row as a complete cached reply', () => {
 expect(save([row({runtime_trace:{status:'error',currentLabel:null,currentToolName:null,currentPhase:'errored',log:[]}})])).toBe(false)
})
