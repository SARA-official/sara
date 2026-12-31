/** Device-local unsent text, isolated by authenticated actor and workspace. */
export function mobileComposerDraftStorageKey(actorId: string | null, tenantId: string | null): string | null {
  return actorId && tenantId ? `sara.chat.mobile-drafts.v1:${JSON.stringify([actorId, tenantId])}` : null
}

const PENDING_WORKSPACE = 'tenant-pending'

export function conversationOwnerKey(tenantScopeId: string | null, threadId: string): string {
  return `${tenantScopeId ?? PENDING_WORKSPACE}:${threadId}`
}

/** What was typed before the workspace was known goes along to it. The same object when nothing waits. */
export function movePendingDrafts(drafts: Record<string, string>, tenantId: string): Record<string, string> {
  const pending = `${PENDING_WORKSPACE}:`
  if (!Object.keys(drafts).some((key) => key.startsWith(pending))) return drafts
  return Object.fromEntries(Object.entries(drafts).map(([key, text]) =>
    [key.startsWith(pending) ? conversationOwnerKey(tenantId, key.slice(pending.length)) : key, text]))
}

/**
 * A stored draft that is read after somebody has begun to type stands in front of the new text, as a
 * message taken back does: neither replaces the other. Returns what has to go in front, if anything.
 */
export function storedDraftInFront(stored: string | undefined, typed: string): string {
  if (!stored || typed.includes(stored)) return ''
  return typed.trim() ? `${stored}\n` : stored
}

/** Keep the existing conversation-owner keys; another workspace's text never restores here. */
export function scopedComposerDrafts(value: unknown, tenantId: string): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([key, text]) =>
    key.startsWith(`${tenantId}:`) && typeof text === 'string' && text.length > 0
  ))
}

export function readMobileComposerDrafts(raw: string | null, tenantId: string): Record<string, string> {
  try { return scopedComposerDrafts(JSON.parse(raw ?? '{}'), tenantId) } catch { return {} }
}
