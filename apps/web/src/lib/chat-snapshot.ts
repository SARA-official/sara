import type { ChatMessage } from './chat-queries'

const PREFIX = 'sara.chat-snapshot:'
const VERSION = 1
let generation = 0
const visibleScopes: Array<{scopeKey: string}> = []

export interface ChatSnapshotScope {
  tenantId: string
  userId: string
  threadId: string
}

export interface ChatSnapshot {
  updatedAt: string
  messages: ChatMessage[]
}

interface StoredMessage {
  id: string
  thread_id: string
  role: ChatMessage['role']
  content: string | null
  created_at: string
  semantic_type?: string | null
  ai_context_enabled?: boolean
}

interface StoredSnapshot extends ChatSnapshotScope {
  version: typeof VERSION
  updatedAt: string
  messages: StoredMessage[]
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

function enabled(): boolean {
  return process.env.NEXT_PUBLIC_CHAT_SNAPSHOT !== '0'
}

function validScope(scope: ChatSnapshotScope): boolean {
  return [scope.tenantId, scope.userId, scope.threadId].every(
    value => typeof value === 'string' && value.length > 0,
  )
}

function key(scope: ChatSnapshotScope): string {
  return `${PREFIX}v${VERSION}:${[scope.tenantId, scope.userId, scope.threadId].map(encodeURIComponent).join(':')}`
}

function snapshotKeys(store: Storage): string[] {
  const keys: string[] = []
  for (let index = 0; index < store.length; index += 1) {
    const value = store.key(index)
    if (value?.startsWith(PREFIX)) keys.push(value)
  }
  return keys
}

function validStoredMessage(value: unknown, threadId: string): value is StoredMessage {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  // A serialized row has exactly the plain fields below: never trust extra payloads on reload.
  return Object.keys(row).every(field => ['id', 'thread_id', 'role', 'content', 'created_at', 'semantic_type', 'ai_context_enabled'].includes(field)) &&
    typeof row.id === 'string' && row.id.length > 0 && !row.id.startsWith('pending-') &&
    row.thread_id === threadId && ['user', 'assistant', 'system'].includes(String(row.role)) &&
    (row.content === null || typeof row.content === 'string') &&
    (row.semantic_type === undefined || row.semantic_type === null || typeof row.semantic_type === 'string') &&
    (row.ai_context_enabled === undefined || typeof row.ai_context_enabled === 'boolean') &&
    typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at))
}

function read(store: Storage, scope: ChatSnapshotScope): StoredSnapshot | null {
  const raw = store.getItem(key(scope))
  if (!raw) return null
  let value: StoredSnapshot
  try {
    value = JSON.parse(raw) as StoredSnapshot
  } catch {
    return null
  }
  if (!value || value.version !== VERSION || value.tenantId !== scope.tenantId ||
    value.userId !== scope.userId || value.threadId !== scope.threadId ||
    typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)) ||
    !Array.isArray(value.messages) || !value.messages.every(row => validStoredMessage(row, scope.threadId))) {
    return null
  }
  return value
}

/** Mounted panes can overlap: only the last opened conversation may replace the snapshot. */
export function activateChatSnapshot(scope: ChatSnapshotScope): () => void {
  const entry = { scopeKey: key(scope) }
  visibleScopes.push(entry)
  // Opening another conversation makes it the sole eligible snapshot, even while it loads.
  try {
    const store = storage()
    if (store) for (const oldKey of snapshotKeys(store)) {
      if (oldKey !== entry.scopeKey) store.removeItem(oldKey)
    }
  } catch { /* unavailable storage does not block opening a conversation */ }
  return () => {
    const index = visibleScopes.indexOf(entry)
    if (index >= 0) visibleScopes.splice(index, 1)
  }
}

/** Capture before starting a read; logout/workspace changes invalidate late completions. */
export function getChatSnapshotGeneration(): number {
  return generation
}

export function loadChatSnapshot(scope: ChatSnapshotScope): ChatSnapshot | null {
  if (!enabled() || !validScope(scope)) return null
  const store = storage()
  if (!store) return null
  try {
    const snapshot = read(store, scope)
    if (!snapshot) return null
    return {
      updatedAt: snapshot.updatedAt,
      messages: snapshot.messages.map(row => ({
        ...row,
        reasoning_content: null,
        used_snippets: null,
        sources: null,
      })),
    }
  } catch {
    return null
  }
}

export function saveChatSnapshot(
  scope: ChatSnapshotScope,
  input: { updatedAt: string; messages: readonly ChatMessage[]; isComplete: boolean; generation: number },
): boolean {
  if (!enabled() || !validScope(scope) || !input.isComplete || input.generation !== generation ||
    !Number.isFinite(Date.parse(input.updatedAt)) ||
    (visibleScopes.length > 0 && visibleScopes.at(-1)?.scopeKey !== key(scope))) return false
  // A pending or running row invalidates the whole pass, rather than making a partial reply look final.
  if (input.messages.some(row => row.id.startsWith('pending-') || row.runtime_trace?.status === 'running' || row.runtime_trace?.status === 'error')) return false
  const store = storage()
  if (!store) return false
  const messages: StoredMessage[] = input.messages
    .filter(row => !row.attachments?.length)
    .map(row => ({
      id: row.id,
      thread_id: row.thread_id,
      role: row.role,
      content: row.content,
      created_at: row.created_at,
      ...(row.semantic_type !== undefined ? { semantic_type: row.semantic_type } : {}),
      ...(row.ai_context_enabled !== undefined ? { ai_context_enabled: row.ai_context_enabled } : {}),
    }))
  if (!messages.every(row => validStoredMessage(row, scope.threadId))) return false
  try {
    const previous = read(store, scope)
    if (previous && Date.parse(previous.updatedAt) > Date.parse(input.updatedAt)) return false
    const next: StoredSnapshot = { ...scope, version: VERSION, updatedAt: input.updatedAt, messages }
    // Write first: a quota error must not destroy the last usable snapshot.
    const target = key(scope)
    store.setItem(target, JSON.stringify(next))
    for (const oldKey of snapshotKeys(store)) {
      if (oldKey !== target) store.removeItem(oldKey)
    }
    return true
  } catch {
    return false
  }
}

/** A fresh app can start with another actor before any chat pane mounts (e.g. Today). */
export function clearChatSnapshotOutsideScope(scope: {userId: string; tenantId?: string | null}): void {
  const store = storage()
  if (!store) return
  try {
    for (const cacheKey of snapshotKeys(store)) {
      const candidate = JSON.parse(store.getItem(cacheKey) ?? 'null') as StoredSnapshot | null
      if (!candidate || candidate.version !== VERSION || !validScope(candidate) ||
        key(candidate) !== cacheKey || !read(store, candidate) || candidate.userId !== scope.userId ||
        (scope.tenantId && candidate.tenantId !== scope.tenantId)) {
        clearChatSnapshot()
        return
      }
    }
  } catch { clearChatSnapshot() }
}

/** Clear all schemas/scopes in this tab, including when the feature is disabled. */
export function clearChatSnapshot(): void {
  generation += 1
  const store = storage()
  if (!store) return
  try {
    for (const oldKey of snapshotKeys(store)) store.removeItem(oldKey)
  } catch {
    // Unavailable storage must not block logout or a workspace change.
  }
}
