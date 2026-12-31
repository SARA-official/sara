/** One request shared by chat controls; the mounted screen owns its local empty-thread reset. */
export const CHAT_NEW_CONVERSATION_EVENT = 'sara:chat-new-conversation'

/** Start a new conversation without replacing the document or remounting the workspace shell. */
export function startNewConversation(router: {
  push: (href: string, options?: { scroll?: boolean }) => void
}): void {
  window.dispatchEvent(new Event(CHAT_NEW_CONVERSATION_EVENT))
  router.push('/chat', { scroll: false })
}

export function chatConversationHref(threadId: string): string {
  return `/chat?conversation=${encodeURIComponent(threadId)}`
}

/** True while the chat route shows a new conversation, not one from the list. */
export function isNewConversationOpen(): boolean {
  return window.location.pathname === '/chat' && !new URLSearchParams(window.location.search).has('conversation')
}

interface ChatPromptHrefOptions {
  autoStart?: boolean
}

/** Builds a one-shot Chat handoff. Auto-start remains explicit rather than inferred from a prompt. */
export function chatPromptHref(prompt: string, options: ChatPromptHrefOptions = {}): string {
  const params = new URLSearchParams({ prompt })
  if (options.autoStart) params.set('submit', '1')
  return `/chat?${params.toString()}`
}
